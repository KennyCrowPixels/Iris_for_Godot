// PC-W3A (mission/pc-wave3-discovery): LAN mDNS auto-discovery for Iris peers.
// Browses the same DNS-SD service type the desktop advertises in
// `controller_server::start_mdns` (`_iris-companion._tcp.local.`) so other
// Iris machines on the LAN can be found without manual pairing.
//
// Security note: discovery only surfaces non-secret TXT metadata (api version,
// optional device id). Tokens/PINs are never advertised or returned here.

use std::collections::HashSet;
use std::net::IpAddr;
use std::time::{Duration, Instant};

use mdns_sd::{ServiceDaemon, ServiceEvent};
use serde::{Deserialize, Serialize};

/// DNS-SD service type advertised by every Iris companion controller.
const MDNS_SERVICE_TYPE: &str = "_iris-companion._tcp.local.";

/// Clamp window for browse timeouts (ms) so callers cannot hang the UI thread
/// or spin forever on a dead network.
const MIN_TIMEOUT_MS: u64 = 300;
const MAX_TIMEOUT_MS: u64 = 5000;

/// One Iris peer discovered on the local network via mDNS.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPeer {
    /// Full mDNS instance name (`<instance>._iris-companion._tcp.local.`).
    pub fullname: String,
    /// Human-friendly instance name from the mDNS advertisement.
    pub display_name: String,
    /// Resolved IPv4 address of the peer.
    pub host_ip: String,
    /// TCP port of the peer's controller endpoint.
    pub port: u16,
    /// Canonical `http://<ip>:<port>` endpoint (dedup key).
    pub base_url: String,
    /// Wire/API version advertised via TXT (defaults to "v1").
    pub api_version: String,
    /// Optional stable device id advertised via TXT (`deviceId`), if present.
    pub device_id: Option<String>,
}

/// Deduplicate discovered peers by `base_url` (first occurrence wins) and
/// sort deterministically by `display_name` (case-insensitive, then base_url
/// as tiebreaker) so unit tests and UI lists are stable.
pub fn dedup_discovered_peers(mut peers: Vec<DiscoveredPeer>) -> Vec<DiscoveredPeer> {
    let mut seen: HashSet<String> = HashSet::new();
    peers.retain(|p| seen.insert(p.base_url.clone()));
    peers.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.base_url.cmp(&b.base_url))
    });
    peers
}

/// Browse `_iris-companion._tcp.local.` for up to `timeout_ms` (clamped to
/// 300..=5000) and return deduplicated, IPv4-resolved peers.
///
/// Runs synchronously (the Tauri command wraps this in `spawn_blocking`).
/// The daemon is always shut down before returning, success or failure.
pub fn discover_lan_peers(timeout_ms: u64) -> Result<Vec<DiscoveredPeer>, String> {
    let timeout = Duration::from_millis(timeout_ms.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS));
    let daemon =
        ServiceDaemon::new().map_err(|e| format!("mDNS daemon failed to start: {e}"))?;
    let receiver = daemon
        .browse(MDNS_SERVICE_TYPE)
        .map_err(|e| format!("mDNS browse failed: {e}"))?;

    let deadline = Instant::now() + timeout;
    let mut peers: Vec<DiscoveredPeer> = Vec::new();

    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let wait = deadline.saturating_duration_since(now).min(Duration::from_millis(100));
        match receiver.recv_timeout(wait) {
            Ok(ServiceEvent::ServiceResolved(info)) => {
                if let Some(peer) = peer_from_service_info(&info) {
                    peers.push(peer);
                }
            }
            // SearchStarted / ServiceRemoved / ServiceUnresolved: ignore.
            Ok(_) => {}
            // recv_timeout elapsed: done browsing.
            Err(_) => break,
        }
    }

    let _ = daemon.shutdown();
    Ok(dedup_discovered_peers(peers))
}

/// Convert a resolved mDNS service into a `DiscoveredPeer`, skipping entries
/// without a usable IPv4 address or an empty instance name.
fn peer_from_service_info(info: &mdns_sd::ServiceInfo) -> Option<DiscoveredPeer> {
    // mdns-sd 0.11 does not expose the instance name directly; derive it from
    // the fullname by stripping the service-type suffix
    // (`<instance>._iris-companion._tcp.local.` -> `<instance>`).
    let fullname = info.get_fullname();
    let display_name = fullname
        .strip_suffix(MDNS_SERVICE_TYPE)
        .unwrap_or(fullname)
        .trim()
        .to_string();
    if display_name.is_empty() {
        return None;
    }
    let host_ip = info
        .get_addresses()
        .iter()
        .find_map(|addr| match addr {
            IpAddr::V4(v4) => Some(v4.to_string()),
            IpAddr::V6(_) => None,
        })?;
    let port = info.get_port();
    if port == 0 {
        return None;
    }
    let api_version = info
        .get_property_val_str("api")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "v1".to_string());
    let device_id = info
        .get_property_val_str("deviceId")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    Some(DiscoveredPeer {
        fullname: info.get_fullname().to_string(),
        display_name,
        host_ip: host_ip.clone(),
        port,
        base_url: format!("http://{host_ip}:{port}"),
        api_version,
        device_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(name: &str, ip: &str, port: u16) -> DiscoveredPeer {
        let base_url = format!("http://{ip}:{port}");
        DiscoveredPeer {
            fullname: format!("{name}._iris-companion._tcp.local."),
            display_name: name.to_string(),
            host_ip: ip.to_string(),
            port,
            base_url,
            api_version: "v1".to_string(),
            device_id: None,
        }
    }

    #[test]
    fn dedup_removes_duplicate_base_urls() {
        let peers = vec![
            peer("alpha", "192.168.1.10", 7787),
            // Same base_url as alpha (different instance name) — must be dropped.
            peer("alpha-dup", "192.168.1.10", 7787),
            peer("beta", "192.168.1.11", 7787),
        ];
        let deduped = dedup_discovered_peers(peers);
        assert_eq!(deduped.len(), 2);
        assert!(deduped.iter().all(|p| p.display_name != "alpha-dup"));
    }

    #[test]
    fn dedup_sorts_deterministically_by_display_name() {
        let peers = vec![
            peer("zeta", "192.168.1.12", 7787),
            peer("Alpha", "192.168.1.10", 7787),
            peer("beta", "192.168.1.11", 7787),
        ];
        let deduped = dedup_discovered_peers(peers);
        let names: Vec<&str> = deduped.iter().map(|p| p.display_name.as_str()).collect();
        assert_eq!(names, vec!["Alpha", "beta", "zeta"]);
    }

    #[test]
    fn discovered_peer_serializes_camel_case() {
        let peer = DiscoveredPeer {
            fullname: "Iris PC._iris-companion._tcp.local.".to_string(),
            display_name: "Iris PC".to_string(),
            host_ip: "192.168.1.20".to_string(),
            port: 7787,
            base_url: "http://192.168.1.20:7787".to_string(),
            api_version: "v1".to_string(),
            device_id: Some("dev-42".to_string()),
        };
        let json = serde_json::to_value(&peer).expect("serialize");
        assert_eq!(json["fullname"], "Iris PC._iris-companion._tcp.local.");
        assert_eq!(json["displayName"], "Iris PC");
        assert_eq!(json["hostIp"], "192.168.1.20");
        assert_eq!(json["port"], 7787);
        assert_eq!(json["baseUrl"], "http://192.168.1.20:7787");
        assert_eq!(json["apiVersion"], "v1");
        assert_eq!(json["deviceId"], "dev-42");
        // No snake_case keys leaked.
        assert!(json.get("host_ip").is_none());
        assert!(json.get("api_version").is_none());
        assert!(json.get("device_id").is_none());
    }

    #[test]
    fn discovered_peer_omits_absent_device_id_as_null() {
        let peer = peer("solo", "192.168.1.30", 7787);
        let json = serde_json::to_value(&peer).expect("serialize");
        assert_eq!(json["deviceId"], serde_json::Value::Null);
    }
}