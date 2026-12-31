#![allow(dead_code)]

//! PC-21: Standalone peer-mesh dispatch & role-handoff helpers.
//!
//! Pure, deterministic policy for deciding whether a delegation request may be
//! dispatched to a paired peer machine. No I/O and no clocks read internally —
//! callers pass their own state (cooldown flag, local-user flags) so every
//! function is unit-testable and side-effect free.
//!
//! Reuses `crate::peer_mesh_registry::check_local_user_priority` for the
//! local-user priority gate so mesh handoff semantics stay consistent with the
//! registry's busy/DND contract.

use serde::{Deserialize, Serialize};

use crate::peer_mesh_registry::check_local_user_priority;

/// Trust classification for the dispatch decision.
///
/// Serialized as camelCase strings. `ReadOnly` mirrors the registry trust
/// vocabulary but adds the mesh-dispatch notion of a peer that may observe but
/// never receive mutating work.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DispatchTrustMode {
    /// Fully trusted peer (owner-verified machine).
    Trusted,
    /// Trust established via handshake verification, revocable.
    Verified,
    /// Known peer but not allowed to receive mesh work.
    Untrusted,
    /// May observe mesh state but must never receive mutating delegation.
    ReadOnly,
}

/// A request to delegate mesh work to a specific paired peer machine.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DelegationRequest {
    /// Stable identifier of the target paired device (`PairedDevice::id`).
    pub target_device_id: String,
    /// Role ids the peer is asked to claim for this delegation.
    pub role_ids: Vec<String>,
    /// Human-readable objective for the delegated work.
    pub objective: String,
    /// Trust classification governing what this peer may be asked to do.
    pub trust_mode: DispatchTrustMode,
}

/// Outcome of evaluating a delegation request against mesh policy.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DispatchDecision {
    /// All gates passed; the delegation may be dispatched.
    Allowed,
    /// Local human is the priority (DND on, or active local turn).
    BlockedLocalPriority,
    /// Target peer exists but is disabled in the registry.
    BlockedDisabledPeer,
    /// Target peer is currently cooling down from a prior failure.
    BlockedCooldown,
    /// Mutating delegation attempted against a `readOnly` trust peer.
    BlockedReadOnlyTrust,
}

/// Pure dispatch gate for peer-mesh delegation.
///
/// Checks, in order:
/// 1. `peer_enabled` — disabled peers are never dispatched to.
/// 2. `in_cooldown` — peers cooling down from prior failures are skipped.
/// 3. Local-user priority via [`check_local_user_priority`] — when the local
///    human is busy (DND or active turn), mesh handoff is refused.
/// 4. `read_only` trust — mutating delegation (non-empty `objective` or
///    `role_ids`) against a `ReadOnly` peer is refused.
///
/// Returns [`DispatchDecision::Allowed`] when every gate passes.
pub fn evaluate_peer_dispatch(
    request: &DelegationRequest,
    peer_enabled: bool,
    in_cooldown: bool,
    local_user_priority: bool,
    dnd_mode: bool,
    local_turn_active: bool,
) -> DispatchDecision {
    // 1. Disabled peers are excluded from mesh use entirely.
    if !peer_enabled {
        return DispatchDecision::BlockedDisabledPeer;
    }

    // 2. Peers cooling down from prior failures are skipped.
    if in_cooldown {
        return DispatchDecision::BlockedCooldown;
    }

    // 3. Local-user priority: the human at the keyboard always wins.
    if check_local_user_priority(local_user_priority, dnd_mode, local_turn_active).is_err() {
        return DispatchDecision::BlockedLocalPriority;
    }

    // 4. Read-only trust peers may observe but never receive mutating work.
    let is_mutating = !request.objective.trim().is_empty() || !request.role_ids.is_empty();
    if request.trust_mode == DispatchTrustMode::ReadOnly && is_mutating {
        return DispatchDecision::BlockedReadOnlyTrust;
    }

    DispatchDecision::Allowed
}

/// Normalize a role stack: trim each id, drop blanks, deduplicate while
/// preserving first-seen order. `primary_role_id` is always considered first.
pub fn normalize_role_stack(primary_role_id: &str, secondary_role_ids: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    let primary = primary_role_id.trim();
    if !primary.is_empty() && seen.insert(primary.to_string()) {
        out.push(primary.to_string());
    }

    for id in secondary_role_ids {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(trust: DispatchTrustMode) -> DelegationRequest {
        DelegationRequest {
            target_device_id: "peer-alpha".to_string(),
            role_ids: vec!["builder".to_string()],
            objective: "run cargo check".to_string(),
            trust_mode: trust,
        }
    }

    #[test]
    fn allowed_when_all_gates_pass() {
        let req = request(DispatchTrustMode::Trusted);
        let decision = evaluate_peer_dispatch(&req, true, false, false, false, false);
        assert_eq!(decision, DispatchDecision::Allowed);
    }

    #[test]
    fn disabled_peer_blocks_dispatch() {
        let req = request(DispatchTrustMode::Trusted);
        let decision = evaluate_peer_dispatch(&req, false, false, false, false, false);
        assert_eq!(decision, DispatchDecision::BlockedDisabledPeer);
    }

    #[test]
    fn cooldown_blocks_dispatch() {
        let req = request(DispatchTrustMode::Trusted);
        let decision = evaluate_peer_dispatch(&req, true, true, false, false, false);
        assert_eq!(decision, DispatchDecision::BlockedCooldown);
    }

    #[test]
    fn local_priority_blocks_dispatch() {
        let req = request(DispatchTrustMode::Trusted);
        // DND on.
        let decision = evaluate_peer_dispatch(&req, true, false, true, true, false);
        assert_eq!(decision, DispatchDecision::BlockedLocalPriority);
        // Local priority enabled with an active local turn.
        let decision2 = evaluate_peer_dispatch(&req, true, false, true, false, true);
        assert_eq!(decision2, DispatchDecision::BlockedLocalPriority);
    }

    #[test]
    fn read_only_trust_rejects_mutating_delegation() {
        let req = request(DispatchTrustMode::ReadOnly);
        let decision = evaluate_peer_dispatch(&req, true, false, false, false, false);
        assert_eq!(decision, DispatchDecision::BlockedReadOnlyTrust);
    }

    #[test]
    fn read_only_trust_allows_empty_observation() {
        let mut req = request(DispatchTrustMode::ReadOnly);
        req.objective = String::new();
        req.role_ids.clear();
        let decision = evaluate_peer_dispatch(&req, true, false, false, false, false);
        assert_eq!(decision, DispatchDecision::Allowed);
    }

    #[test]
    fn gate_order_disabled_beats_cooldown_and_priority() {
        let req = request(DispatchTrustMode::Trusted);
        // Disabled takes precedence over cooldown and local priority.
        let decision = evaluate_peer_dispatch(&req, false, true, true, true, true);
        assert_eq!(decision, DispatchDecision::BlockedDisabledPeer);
    }

    #[test]
    fn role_stack_normalization_dedups_and_trims() {
        let secondary = vec![
            "reviewer".to_string(),
            "  builder  ".to_string(),
            String::new(),
            "reviewer".to_string(),
            "   ".to_string(),
        ];
        let stack = normalize_role_stack("builder", &secondary);
        assert_eq!(stack, vec!["builder".to_string(), "reviewer".to_string()]);
    }

    #[test]
    fn role_stack_preserves_order_and_drops_blank_primary() {
        let secondary = vec![
            "reviewer".to_string(),
            "planner".to_string(),
            "reviewer".to_string(),
        ];
        let stack = normalize_role_stack("   ", &secondary);
        assert_eq!(
            stack,
            vec!["reviewer".to_string(), "planner".to_string()]
        );
    }

    #[test]
    fn delegation_request_serializes_camel_case() {
        let req = request(DispatchTrustMode::ReadOnly);
        let json = serde_json::to_string(&req).unwrap();
        assert!(json.contains("\"targetDeviceId\""));
        assert!(json.contains("\"roleIds\""));
        assert!(json.contains("\"trustMode\":\"readOnly\""));
    }

    #[test]
    fn dispatch_decision_serializes_camel_case() {
        let json = serde_json::to_string(&DispatchDecision::BlockedReadOnlyTrust).unwrap();
        assert_eq!(json, "\"blockedReadOnlyTrust\"");
    }
}