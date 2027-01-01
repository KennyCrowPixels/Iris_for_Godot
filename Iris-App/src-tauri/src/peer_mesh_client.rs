#![allow(dead_code)]

// PC-W2A (pc/wave2-mesh-backend): Standalone peer-mesh HTTP client + single-writer
// baton fencing + hop-budget breaker. Wired into commands/tools in PC-W2B & Wave 3.
//
// Security note: bearer tokens are attached to outgoing requests but NEVER
// logged, printed, or included in error messages.

use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Wire protocol version shared by all `/api/peer/*` endpoints.
pub const PEER_PROTOCOL_VERSION: u32 = 1;

/// Default maximum delegation/review hop count (PC-W2A).
pub const DEFAULT_MAX_HOPS: u8 = 3;

/// Single-writer baton: exclusive right for one device to advance a shared
/// mesh job. Fenced by a monotonically increasing `generation` so a stale
/// holder (or a replayed handoff) can never clobber a newer one.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SingleWriterBaton {
    /// Device currently allowed to write to the shared job.
    pub holder_device_id: String,
    /// Monotonic fencing token; every successful transfer increments it.
    pub generation: u64,
    /// Unix epoch seconds when the current holder acquired the baton.
    pub acquired_at_epoch_secs: u64,
    /// Human-readable reason recorded for audit (no secrets, no tokens).
    pub reason: String,
}

impl SingleWriterBaton {
    /// Attempt to transfer the baton to `next_holder` with fencing.
    ///
    /// Rules:
    /// - With no current baton, the first acquire succeeds when
    ///   `expected_gen == 0` and starts at generation 1.
    /// - With a current baton, `expected_gen` must equal the current
    ///   generation; stale (lower) or ahead (higher) values are rejected and
    ///   the baton stays with its current holder.
    /// - On success the generation increments and the holder/timestamp/reason
    ///   are replaced.
    pub fn try_transfer(
        current: Option<&SingleWriterBaton>,
        next_holder: &str,
        expected_gen: u64,
        now_secs: u64,
        reason: &str,
    ) -> Result<SingleWriterBaton, String> {
        if next_holder.trim().is_empty() {
            return Err("next holder device id must not be empty".into());
        }
        match current {
            None => {
                if expected_gen != 0 {
                    return Err(format!(
                        "no baton is held; expected generation must be 0, got {expected_gen}"
                    ));
                }
                Ok(SingleWriterBaton {
                    holder_device_id: next_holder.to_string(),
                    generation: 1,
                    acquired_at_epoch_secs: now_secs,
                    reason: reason.to_string(),
                })
            }
            Some(baton) => {
                if expected_gen != baton.generation {
                    return Err(format!(
                        "stale or mismatched baton generation: expected {expected_gen}, current {}",
                        baton.generation
                    ));
                }
                Ok(SingleWriterBaton {
                    holder_device_id: next_holder.to_string(),
                    generation: baton.generation + 1,
                    acquired_at_epoch_secs: now_secs,
                    reason: reason.to_string(),
                })
            }
        }
    }
}

/// Hop-count breaker: caps peer delegation/review loops so a job can never
/// ping-pong between machines forever.
///
/// Returns `current_hops + 1` when the new hop count is within budget, or an
/// error string when the delegation would exceed `max_hops`.
pub fn check_hop_budget(current_hops: u8, max_hops: u8) -> Result<u8, String> {
    let next = current_hops.saturating_add(1);
    if next > max_hops {
        return Err(format!(
            "hop budget exceeded: {current_hops} hops already used, limit {max_hops}"
        ));
    }
    Ok(next)
}

/// Trim trailing `/` characters so `{base}/api/peer/...` never double-slashes.
pub fn normalize_base_url(base_url: &str) -> String {
    base_url.trim_end_matches('/').to_string()
}

fn peer_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .connect_timeout(Duration::from_secs(5))
        .build()
}

fn delegate_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .build()
}

fn bearer(token: &str) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Ok(value) = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}")) {
        headers.insert(reqwest::header::AUTHORIZATION, value);
    }
    headers
}

/// GET `{base}/api/peer/card` — fetch a peer's heartbeat card.
pub async fn fetch_peer_card(base_url: &str, token: &str) -> Result<serde_json::Value, String> {
    let client = peer_client().map_err(|e| format!("peer card client unavailable: {e}"))?;
    let url = format!("{}/api/peer/card", normalize_base_url(base_url));
    let response = client
        .get(&url)
        .headers(bearer(token))
        .send()
        .await
        .map_err(|e| format!("peer card request failed: {}", redact_transport_error(&e)))?;
    let status = response.status();
    let body = response
        .json::<serde_json::Value>()
        .await
        .map_err(|e| format!("peer card returned invalid JSON: {e}"))?;
    if !status.is_success() {
        return Err(format!("peer card request rejected with HTTP {status}"));
    }
    Ok(body)
}

/// GET `{base}/api/peer/snapshot` (optional `?tab_id=`) — fetch a peer snapshot.
pub async fn fetch_peer_snapshot(
    base_url: &str,
    token: &str,
    tab_id: Option<u32>,
) -> Result<serde_json::Value, String> {
    let client = peer_client().map_err(|e| format!("peer snapshot client unavailable: {e}"))?;
    let url = match tab_id {
        Some(tab_id) => format!(
            "{}/api/peer/snapshot?tab_id={tab_id}",
            normalize_base_url(base_url)
        ),
        None => format!("{}/api/peer/snapshot", normalize_base_url(base_url)),
    };
    let response = client
        .get(&url)
        .headers(bearer(token))
        .send()
        .await
        .map_err(|e| format!("peer snapshot request failed: {}", redact_transport_error(&e)))?;
    let status = response.status();
    let body = response
        .json::<serde_json::Value>()
        .await
        .map_err(|e| format!("peer snapshot returned invalid JSON: {e}"))?;
    if !status.is_success() {
        return Err(format!("peer snapshot request rejected with HTTP {status}"));
    }
    Ok(body)
}

/// POST `{base}/api/peer/delegate` — send a delegation payload to a peer.
pub async fn send_peer_delegation(
    base_url: &str,
    token: &str,
    payload: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let client = delegate_client().map_err(|e| format!("peer delegate client unavailable: {e}"))?;
    let url = format!("{}/api/peer/delegate", normalize_base_url(base_url));
    let response = client
        .post(&url)
        .headers(bearer(token))
        .json(payload)
        .send()
        .await
        .map_err(|e| format!("peer delegate request failed: {}", redact_transport_error(&e)))?;
    let status = response.status();
    let body = response
        .json::<serde_json::Value>()
        .await
        .map_err(|e| format!("peer delegate returned invalid JSON: {e}"))?;
    if !status.is_success() {
        return Err(format!("peer delegate request rejected with HTTP {status}"));
    }
    Ok(body)
}

/// Reduce a reqwest transport error to a safe message. reqwest errors do not
/// include bearer header material, but we still never surface request bodies.
fn redact_transport_error(error: &reqwest::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn baton_initial_acquire_starts_at_generation_one() {
        let baton = SingleWriterBaton::try_transfer(None, "iris-pc", 0, 100, "boot").unwrap();
        assert_eq!(baton.holder_device_id, "iris-pc");
        assert_eq!(baton.generation, 1);
        assert_eq!(baton.acquired_at_epoch_secs, 100);
        assert_eq!(baton.reason, "boot");
    }

    #[test]
    fn baton_initial_acquire_rejects_nonzero_expected_generation() {
        assert!(SingleWriterBaton::try_transfer(None, "iris-pc", 7, 100, "boot").is_err());
    }

    #[test]
    fn baton_handoff_is_monotonic() {
        let first = SingleWriterBaton::try_transfer(None, "iris-pc", 0, 100, "boot").unwrap();
        let second = SingleWriterBaton::try_transfer(Some(&first), "iris-mac", 1, 200, "handoff")
            .unwrap();
        assert_eq!(second.holder_device_id, "iris-mac");
        assert_eq!(second.generation, 2);
        assert_eq!(second.acquired_at_epoch_secs, 200);
        let third = SingleWriterBaton::try_transfer(Some(&second), "iris-pc", 2, 300, "handback")
            .unwrap();
        assert_eq!(third.generation, 3);
    }

    #[test]
    fn baton_rejects_stale_generation() {
        let first = SingleWriterBaton::try_transfer(None, "iris-pc", 0, 100, "boot").unwrap();
        let second = SingleWriterBaton::try_transfer(Some(&first), "iris-mac", 1, 200, "handoff")
            .unwrap();
        // Stale holder replays an old generation: rejected, baton untouched.
        assert!(SingleWriterBaton::try_transfer(Some(&second), "iris-pc", 1, 300, "stale").is_err());
        // Ahead-of-time generation is also rejected.
        assert!(SingleWriterBaton::try_transfer(Some(&second), "iris-pc", 99, 300, "ahead").is_err());
        // Empty holder is rejected.
        assert!(SingleWriterBaton::try_transfer(Some(&second), "  ", 2, 300, "empty").is_err());
    }

    #[test]
    fn hop_budget_caps_delegation_loops() {
        assert_eq!(check_hop_budget(0, DEFAULT_MAX_HOPS).unwrap(), 1);
        assert_eq!(check_hop_budget(2, DEFAULT_MAX_HOPS).unwrap(), 3);
        assert!(check_hop_budget(3, DEFAULT_MAX_HOPS).is_err());
        assert!(check_hop_budget(255, DEFAULT_MAX_HOPS).is_err());
    }

    #[test]
    fn base_url_trims_trailing_slashes() {
        assert_eq!(normalize_base_url("http://127.0.0.1:1435/"), "http://127.0.0.1:1435");
        assert_eq!(normalize_base_url("http://127.0.0.1:1435///"), "http://127.0.0.1:1435");
        assert_eq!(normalize_base_url("http://127.0.0.1:1435"), "http://127.0.0.1:1435");
    }
}