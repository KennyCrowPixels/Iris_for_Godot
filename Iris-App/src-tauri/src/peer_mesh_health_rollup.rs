#![allow(dead_code)]

//! PC-23: Standalone peer-mesh health rollup summary helper.
//!
//! Aggregates per-peer mesh state into a single [`MeshRollupCounts`] snapshot
//! for status surfaces. Pure logic only — no I/O, no clocks read internally;
//! callers pass `now_epoch_secs` so cooldown checks are deterministic and
//! unit-testable.

use crate::bridge_diagnostics::BridgeHealthStatus;
use crate::peer_mesh_backoff::{is_in_cooldown, PeerBackoffState};

/// One peer's contribution to the rollup. Kept minimal so callers can build
/// snapshots from registry entries without exposing internal types.
#[derive(Debug, Clone, Default)]
pub struct MeshPeerReport {
    /// Whether the peer is currently occupied with local work.
    pub busy: bool,
    /// Backoff bookkeeping for the peer (used for cooldown detection).
    pub backoff: PeerBackoffState,
}

/// Aggregate counts across the whole mesh for a single rollup instant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MeshRollupCounts {
    /// Total peers observed (online + cooling down).
    pub total: usize,
    /// Peers considered online (not in cooldown).
    pub online: usize,
    /// Online peers flagged busy.
    pub busy: usize,
    /// Peers currently in retry cooldown (counted as not online).
    pub in_cooldown: usize,
    /// Bridges whose health status is not [`BridgeHealthStatus::Healthy`].
    pub degraded_bridges: usize,
}

/// Summarize mesh health from per-peer reports plus bridge statuses.
///
/// A peer counts as *online* when `!is_in_cooldown(&peer.backoff, now_epoch_secs)`.
/// Busy peers that are in cooldown are counted only under `in_cooldown`, not
/// under `busy` or `online`. Degraded bridges are counted independently of
/// peers: any status other than `Healthy` increments `degraded_bridges`.
pub fn summarize_mesh_health(
    peers: &[MeshPeerReport],
    bridges: &[BridgeHealthStatus],
    now_epoch_secs: u64,
) -> MeshRollupCounts {
    let mut counts = MeshRollupCounts {
        total: peers.len(),
        ..MeshRollupCounts::default()
    };

    for peer in peers {
        if is_in_cooldown(&peer.backoff, now_epoch_secs) {
            counts.in_cooldown += 1;
            continue;
        }
        counts.online += 1;
        if peer.busy {
            counts.busy += 1;
        }
    }

    counts.degraded_bridges = bridges
        .iter()
        .filter(|status| **status != BridgeHealthStatus::Healthy)
        .count();

    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(busy: bool, cooldown_until: u64) -> MeshPeerReport {
        MeshPeerReport {
            busy,
            backoff: PeerBackoffState {
                consecutive_failures: 0,
                last_error_code: None,
                cooldown_until_epoch_secs: cooldown_until,
            },
        }
    }

    #[test]
    fn empty_rollup_is_all_zero() {
        let counts = summarize_mesh_health(&[], &[], 1_000);
        assert_eq!(counts, MeshRollupCounts::default());
        assert_eq!(counts.total, 0);
    }

    #[test]
    fn mixed_rollup_counts_online_busy_and_cooldown() {
        let peers = vec![
            peer(false, 0),          // online, idle
            peer(true, 0),           // online, busy
            peer(true, 2_000),       // busy but in cooldown -> not online/busy
            peer(false, 1_000),      // deadline == now -> NOT in cooldown (strict >)
        ];
        let counts = summarize_mesh_health(&peers, &[], 1_000);
        assert_eq!(
            counts,
            MeshRollupCounts {
                total: 4,
                online: 3,
                busy: 1,
                in_cooldown: 1,
                degraded_bridges: 0,
            }
        );
    }

    #[test]
    fn cooldown_peer_excluded_from_online_and_busy() {
        let peers = vec![peer(true, 5_000)];
        let counts = summarize_mesh_health(&peers, &[], 1_000);
        assert_eq!(counts.total, 1);
        assert_eq!(counts.online, 0);
        assert_eq!(counts.busy, 0);
        assert_eq!(counts.in_cooldown, 1);
    }

    #[test]
    fn degraded_bridges_count_only_non_healthy() {
        let bridges = [
            BridgeHealthStatus::Healthy,
            BridgeHealthStatus::Unreachable,
            BridgeHealthStatus::MissingStdioCommand,
            BridgeHealthStatus::DetachedCaptureUnsupported,
            BridgeHealthStatus::Healthy,
        ];
        let counts = summarize_mesh_health(&[], &bridges, 1_000);
        assert_eq!(counts.degraded_bridges, 3);
        assert_eq!(counts.total, 0);
    }

    #[test]
    fn combined_peers_and_bridges() {
        let peers = vec![peer(false, 0), peer(true, 0), peer(false, 9_999)];
        let bridges = [BridgeHealthStatus::Unreachable, BridgeHealthStatus::Healthy];
        let counts = summarize_mesh_health(&peers, &bridges, 500);
        assert_eq!(
            counts,
            MeshRollupCounts {
                total: 3,
                online: 2,
                busy: 1,
                in_cooldown: 1,
                degraded_bridges: 1,
            }
        );
    }
}