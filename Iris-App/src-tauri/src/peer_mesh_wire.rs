#![allow(dead_code)]
// PC-17 (pc/phase-c-prep): Standalone wire payload & priority-gate contracts for
// the Phase E peer mesh. Self-contained by design: no `crate::peer_mesh`
// dependency. Wired into controller_server.rs in Phase E.
//
// Security note: `validate_bearer_token` performs a constant-time-style byte
// comparison and NEVER logs, stores, or Debug-prints token material.

use serde::{Deserialize, Serialize};

use crate::peer_mesh_registry::{check_local_user_priority, TrustMode};
use crate::peer_snapshot_builder::PeerSnapshot;

/// Wire response carrying one peer's liveness card (mirrors `PeerHeartbeatCard`
/// field-for-field so the mesh contract is explicit at the HTTP boundary).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerCardResponse {
    /// Matches `PairedDevice::id` of the reporting peer.
    pub device_id: String,
    pub display_name: String,
    pub base_url: String,
    pub trust_mode: TrustMode,
    /// Unix epoch milliseconds of the last received heartbeat.
    pub last_seen_unix_ms: u64,
    /// Whether the peer currently accepts mesh tasks.
    pub online: bool,
    /// Task id the peer is actively executing, if any.
    pub active_task_id: Option<String>,
}

/// Wire response for a snapshot request that passed the priority gate.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerSnapshotResponse {
    /// Task id the snapshot belongs to (empty when no snapshot is active).
    pub task_id: String,
    /// True when the peer has an active snapshot to report.
    pub has_snapshot: bool,
    /// The sanitized snapshot, or `None` when the peer is idle.
    pub snapshot: Option<PeerSnapshot>,
}

/// Wire response returned when the priority gate rejects a mesh request.
/// Serialized with `code: "busy_with_local_user"` (camelCase, matching the
/// registry gate's error token).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerBusyResponse {
    /// Stable machine-readable rejection code.
    pub code: String,
    /// Human-readable explanation (no private snapshot data).
    pub message: String,
    /// Suggested backoff before the requester retries.
    pub retry_after_secs: u64,
}

impl PeerBusyResponse {
    /// Build the standard busy response with a 30s default backoff.
    pub fn busy(message: impl Into<String>) -> Self {
        PeerBusyResponse {
            code: "busy_with_local_user".to_string(),
            message: message.into(),
            retry_after_secs: 30,
        }
    }
}

/// Evaluate a snapshot request against the local-user priority gate.
///
/// Reuses `crate::peer_mesh_registry::check_local_user_priority`:
/// - DND mode on, OR local user priority enabled AND a local turn active
///   -> `Err(PeerBusyResponse { code: "busy_with_local_user", .. })`.
/// - Otherwise `Ok(PeerSnapshotResponse)` carrying the snapshot when present,
///   or `has_snapshot: false` with a `None` snapshot when the peer is idle.
pub fn evaluate_snapshot_request(
    local_user_priority: bool,
    dnd_mode: bool,
    local_turn_active: bool,
    snapshot: Option<PeerSnapshot>,
) -> Result<PeerSnapshotResponse, PeerBusyResponse> {
    check_local_user_priority(local_user_priority, dnd_mode, local_turn_active)
        .map_err(|_| {
            PeerBusyResponse::busy(
                "Peer is reserved for the local user (DND or active local turn).",
            )
        })?;
    match snapshot {
        Some(snap) => Ok(PeerSnapshotResponse {
            task_id: snap.task_id.clone(),
            has_snapshot: true,
            snapshot: Some(snap),
        }),
        None => Ok(PeerSnapshotResponse {
            task_id: String::new(),
            has_snapshot: false,
            snapshot: None,
        }),
    }
}

/// Constant-time-style bearer token check.
///
/// Compares `provided` against `expected` byte-by-byte without early exit on
/// the first mismatch, so comparison timing does not leak token prefixes.
/// Never logs or retains token material. An empty `expected` token always
/// fails (a peer must not authenticate against a blank secret).
pub fn validate_bearer_token(provided: Option<&str>, expected: &str) -> bool {
    let provided = match provided {
        Some(p) => p.as_bytes(),
        None => return false,
    };
    let expected = expected.as_bytes();
    if expected.is_empty() {
        return false;
    }
    // Length mismatch is reported via the accumulator; the byte loop still
    // runs over the full expected length to keep timing uniform.
    let mut diff = (provided.len() ^ expected.len()) as u8;
    for i in 0..expected.len() {
        let p = if i < provided.len() { provided[i] } else { 0 };
        diff |= p ^ expected[i];
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer_snapshot_builder::PeerSnapshot;

    fn sample_snapshot() -> PeerSnapshot {
        PeerSnapshot {
            tab_id: "tab-1".to_string(),
            task_id: "task-42".to_string(),
            objective: "refactor parser".to_string(),
            step_index: 3,
            total_steps: 10,
            current_tool: "read_file".to_string(),
            elapsed_secs: 12,
            stuck_signal: false,
            reasoning_tail: vec!["step 3 done".to_string()],
            git_branch: "feat/multi-iris-team".to_string(),
            touched_paths: vec!["src/main.rs".to_string()],
            redacted: false,
        }
    }

    // --- Priority gate: busy / DND rejection ---

    #[test]
    fn dnd_mode_rejects_with_busy_code() {
        let res = evaluate_snapshot_request(false, true, false, Some(sample_snapshot()));
        let err = res.unwrap_err();
        assert_eq!(err.code, "busy_with_local_user");
        assert!(err.retry_after_secs > 0);
    }

    #[test]
    fn local_priority_with_active_turn_rejects() {
        let res = evaluate_snapshot_request(true, false, true, None);
        assert_eq!(res.unwrap_err().code, "busy_with_local_user");
    }

    #[test]
    fn local_priority_without_active_turn_allows() {
        let res = evaluate_snapshot_request(true, false, false, None);
        assert!(res.is_ok());
    }

    #[test]
    fn idle_peer_allows() {
        let res = evaluate_snapshot_request(false, false, false, None);
        assert!(res.is_ok());
    }

    // --- Snapshot responses ---

    #[test]
    fn active_snapshot_response_carries_snapshot() {
        let res = evaluate_snapshot_request(false, false, false, Some(sample_snapshot())).unwrap();
        assert!(res.has_snapshot);
        assert_eq!(res.task_id, "task-42");
        assert_eq!(res.snapshot.unwrap().tab_id, "tab-1");
    }

    #[test]
    fn missing_snapshot_response_has_empty_task_id() {
        let res = evaluate_snapshot_request(false, false, false, None).unwrap();
        assert!(!res.has_snapshot);
        assert_eq!(res.task_id, "");
        assert!(res.snapshot.is_none());
    }

    #[test]
    fn busy_response_serializes_camel_case_with_code() {
        let json = serde_json::to_string(&PeerBusyResponse::busy("test")).unwrap();
        assert!(json.contains("\"code\":\"busy_with_local_user\""));
        assert!(json.contains("\"retryAfterSecs\":30"));
    }

    // --- Bearer token validation ---

    #[test]
    fn token_match_is_accepted() {
        assert!(validate_bearer_token(Some("s3cret-token"), "s3cret-token"));
    }

    #[test]
    fn token_mismatch_is_rejected() {
        assert!(!validate_bearer_token(Some("wrong-token"), "s3cret-token"));
    }

    #[test]
    fn missing_token_is_rejected() {
        assert!(!validate_bearer_token(None, "s3cret-token"));
    }

    #[test]
    fn length_mismatch_is_rejected() {
        assert!(!validate_bearer_token(Some("short"), "s3cret-token-longer"));
        assert!(!validate_bearer_token(Some("longer-token"), "short"));
    }

    #[test]
    fn empty_expected_token_is_rejected() {
        assert!(!validate_bearer_token(Some("anything"), ""));
        assert!(!validate_bearer_token(None, ""));
    }
}