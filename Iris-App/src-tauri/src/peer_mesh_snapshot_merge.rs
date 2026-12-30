#![allow(dead_code)]
// PC-16 (pc/phase-c-prep): Standalone bridge adapter merging a peer mesh
// heartbeat card with its optional sanitized snapshot for Phase E UI use.
// Self-contained by design: no `crate::peer_mesh` dependency.
// Wired into controller_server.rs / UI in Phase E.

use serde::{Deserialize, Serialize};

use crate::peer_mesh_registry::PeerHeartbeatCard;
use crate::peer_snapshot_builder::{format_snapshot_compact_summary, PeerSnapshot};

/// UI-facing summary of one peer: heartbeat card facts plus a compact
/// snapshot summary. Never carries private snapshot fields (objective,
/// reasoning, git branch) beyond what `format_snapshot_compact_summary`
/// already sanitizes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerPeerSummary {
    pub device_id: String,
    pub display_name: String,
    pub online: bool,
    /// Coarse state label derived from the card/snapshot.
    pub state: String,
    /// True when the peer is busy with a local (mesh) task.
    pub busy_with_local_user: bool,
    /// Compact snapshot summary, or "no active snapshot" when absent.
    pub snapshot_summary: String,
    /// Mirrors `PeerSnapshot::redacted`; false when no snapshot is present.
    pub redacted: bool,
}

/// Merge a heartbeat card with its optional sanitized snapshot into a UI summary.
///
/// - `None` snapshot -> `snapshot_summary` is `"no active snapshot"`, `redacted` is false.
/// - `Some(snap)` -> summary via `format_snapshot_compact_summary`; `redacted`
///   reflects `snap.redacted` exactly (the formatter already replaces private
///   fields with `[redacted]`, so no private data leaks).
pub fn merge_card_and_snapshot(
    card: &PeerHeartbeatCard,
    snap: Option<&PeerSnapshot>,
) -> PeerPeerSummary {
    let busy = card.active_task_id.is_some();
    let (snapshot_summary, redacted) = match snap {
        Some(s) => (format_snapshot_compact_summary(s), s.redacted),
        None => ("no active snapshot".to_string(), false),
    };
    let state = if !card.online {
        "offline".to_string()
    } else if busy {
        "busy".to_string()
    } else {
        "idle".to_string()
    };
    PeerPeerSummary {
        device_id: card.device_id.clone(),
        display_name: card.display_name.clone(),
        online: card.online,
        state,
        busy_with_local_user: busy,
        snapshot_summary,
        redacted,
    }
}

/// Order peers for UI display: online peers first, then non-busy peers
/// within each online group, then case-insensitive `display_name`.
pub fn sort_peers_for_ui(peers: &mut [PeerPeerSummary]) {
    peers.sort_by(|a, b| {
        // Online first (online peers sort ahead of offline ones).
        b.online
            .cmp(&a.online)
            // Non-busy first within the same online group.
            .then(a.busy_with_local_user.cmp(&b.busy_with_local_user))
            // Case-insensitive display name as final tiebreak.
            .then(
                a.display_name
                    .to_lowercase()
                    .cmp(&b.display_name.to_lowercase()),
            )
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer_mesh_registry::TrustMode;

    fn card(device_id: &str, display_name: &str, online: bool, active_task: Option<&str>) -> PeerHeartbeatCard {
        PeerHeartbeatCard {
            device_id: device_id.to_string(),
            display_name: display_name.to_string(),
            base_url: "http://192.168.1.20:7787".to_string(),
            trust_mode: TrustMode::Trusted,
            last_seen_unix_ms: 0,
            online,
            active_task_id: active_task.map(|s| s.to_string()),
        }
    }

    fn snap(objective: &str, redacted: bool) -> PeerSnapshot {
        PeerSnapshot {
            tab_id: "tab-1".to_string(),
            task_id: "task-1".to_string(),
            objective: objective.to_string(),
            step_index: 2,
            total_steps: 5,
            current_tool: "shell".to_string(),
            elapsed_secs: 30,
            stuck_signal: false,
            reasoning_tail: vec!["step two".to_string()],
            git_branch: "pc/phase-c-prep".to_string(),
            touched_paths: vec![],
            redacted,
        }
    }

    #[test]
    fn merge_none_snapshot_has_placeholder_and_not_redacted() {
        let c = card("dev-1", "Alpha", true, None);
        let s = merge_card_and_snapshot(&c, None);
        assert_eq!(s.snapshot_summary, "no active snapshot");
        assert!(!s.redacted);
        assert!(!s.busy_with_local_user);
        assert_eq!(s.state, "idle");
        assert_eq!(s.device_id, "dev-1");
        assert_eq!(s.display_name, "Alpha");
        assert!(s.online);
    }

    #[test]
    fn merge_active_snapshot_uses_compact_summary() {
        let c = card("dev-2", "Beta", true, Some("task-1"));
        let s = merge_card_and_snapshot(&c, Some(&snap("do the thing", false)));
        assert!(s.snapshot_summary.starts_with("[tab-1] task=task-1 step 2/5"));
        assert!(s.snapshot_summary.contains("objective: do the thing"));
        assert!(!s.redacted);
        assert!(s.busy_with_local_user);
        assert_eq!(s.state, "busy");
    }

    #[test]
    fn merge_redacted_snapshot_reflects_redaction_without_leaking() {
        let c = card("dev-3", "Gamma", true, Some("task-2"));
        let s = merge_card_and_snapshot(&c, Some(&snap("secret objective", true)));
        assert!(s.redacted);
        assert!(s.snapshot_summary.contains("objective: [redacted]"));
        assert!(!s.snapshot_summary.contains("secret objective"));
        assert!(!s.snapshot_summary.contains("pc/phase-c-prep"));
    }

    #[test]
    fn sort_peers_online_first_then_non_busy_then_name() {
        let mut peers = vec![
            PeerPeerSummary {
                device_id: "d1".into(),
                display_name: "zeta".into(),
                online: false,
                state: "offline".into(),
                busy_with_local_user: false,
                snapshot_summary: String::new(),
                redacted: false,
            },
            PeerPeerSummary {
                device_id: "d2".into(),
                display_name: "Alpha".into(),
                online: true,
                state: "busy".into(),
                busy_with_local_user: true,
                snapshot_summary: String::new(),
                redacted: false,
            },
            PeerPeerSummary {
                device_id: "d3".into(),
                display_name: "beta".into(),
                online: true,
                state: "idle".into(),
                busy_with_local_user: false,
                snapshot_summary: String::new(),
                redacted: false,
            },
            PeerPeerSummary {
                device_id: "d4".into(),
                display_name: "Charlie".into(),
                online: false,
                state: "offline".into(),
                busy_with_local_user: true,
                snapshot_summary: String::new(),
                redacted: false,
            },
        ];
        sort_peers_for_ui(&mut peers);
        let names: Vec<&str> = peers.iter().map(|p| p.display_name.as_str()).collect();
        // Online non-busy first (beta), then online busy (Alpha),
        // then offline non-busy (Charlie before zeta? no: offline group
        // sorts by busy then name -> Charlie (busy) after zeta (non-busy)).
        assert_eq!(names, vec!["beta", "Alpha", "zeta", "Charlie"]);
    }

    #[test]
    fn sort_peers_case_insensitive_name_tiebreak() {
        let mut peers = vec![
            PeerPeerSummary {
                device_id: "d1".into(),
                display_name: "alpha".into(),
                online: true,
                state: "idle".into(),
                busy_with_local_user: false,
                snapshot_summary: String::new(),
                redacted: false,
            },
            PeerPeerSummary {
                device_id: "d2".into(),
                display_name: "Alpha".into(),
                online: true,
                state: "idle".into(),
                busy_with_local_user: false,
                snapshot_summary: String::new(),
                redacted: false,
            },
            PeerPeerSummary {
                device_id: "d3".into(),
                display_name: "Bravo".into(),
                online: true,
                state: "idle".into(),
                busy_with_local_user: false,
                snapshot_summary: String::new(),
                redacted: false,
            },
        ];
        sort_peers_for_ui(&mut peers);
        let names: Vec<&str> = peers.iter().map(|p| p.display_name.as_str()).collect();
        // "alpha" and "Alpha" tie case-insensitively; stable sort keeps input
        // order between them, and "Bravo" comes last either way.
        assert_eq!(names[2], "Bravo");
        assert_eq!(names[0].to_lowercase(), "alpha");
        assert_eq!(names[1].to_lowercase(), "alpha");
    }
}