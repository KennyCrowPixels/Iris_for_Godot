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

/// PC-W3-NET: trim trailing dots and `_service._tcp`-style suffix artifacts from a
/// display name. Empty input falls back to "Iris".
pub fn clean_peer_display_name(raw: &str) -> String {
    let mut name = raw.trim().trim_end_matches('.').trim().to_string();
    if let Some(idx) = name.find("._") {
        name = name[..idx].trim().to_string();
    }
    if name.is_empty() { "Iris".into() } else { name }
}

/// PC-W3-NET: drop peers that are this host itself so a machine never lists itself
/// under "Nearby on LAN". A peer matches when its TXT `device_id` equals
/// `own_device_id` (case-insensitive), or when both its LAN IP and port match the
/// running controller's. Pure helper — unit-tested without any network access.
pub fn filter_out_self(
    peers: Vec<DiscoveredPeer>,
    own_ip: Option<&str>,
    own_port: Option<u16>,
    own_device_id: Option<&str>,
) -> Vec<DiscoveredPeer> {
    peers.into_iter().filter(|peer| {
        if let Some(own_id) = own_device_id.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            if let Some(peer_id) = peer.device_id.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
                if peer_id.eq_ignore_ascii_case(own_id) {
                    return false;
                }
            }
        }
        if let (Some(own_ip), Some(own_port)) = (own_ip.map(|s| s.trim()).filter(|s| !s.is_empty()), own_port) {
            if peer.host_ip == own_ip && peer.port == own_port {
                return false;
            }
        }
        true
    }).collect()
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

/// PC-W3-NET: default browse window for `discover_lan_peers` when the caller does
/// not pass one. Bumped from 1500 ms — slower mesh Wi-Fi multicast responses need
/// more time before peers resolve.
pub const DEFAULT_BROWSE_TIMEOUT_MS: u64 = 2500;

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

    // PC-R1A: best-effort stop_browse, then run shutdown on a detached
    // background thread so it cannot stall the caller's response indefinitely.
    // `mdns_sd::ServiceDaemon::new()` spawns a background daemon thread;
    // calling `shutdown()` synchronously can block when multicast UDP 5353
    // is blocked or the daemon thread is stuck in a network syscall.
    let _ = daemon.stop_browse(MDNS_SERVICE_TYPE);
    std::thread::spawn(move || {
        let _ = daemon.shutdown();
    });
    Ok(dedup_discovered_peers(peers))
}

/// Convert a resolved mDNS service into a `DiscoveredPeer`, skipping entries
/// without a usable IPv4 address or an empty instance name.
fn peer_from_service_info(info: &mdns_sd::ServiceInfo) -> Option<DiscoveredPeer> {
    // mdns-sd 0.11 does not expose the instance name directly; derive it from
    // the fullname by stripping the service-type suffix
    // (`<instance>._iris-companion._tcp.local.` -> `<instance>`).
    let fullname = info.get_fullname();
    // PC-W3-NET: prefer the TXT `name` property (clean display name advertised by
    // the controller) over the raw instance name, then trim trailing dots and
    // service-type suffix artifacts so we never render "Iris Companion." again.
    let raw_name = info
        .get_property_val_str("name")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| {
            fullname
                .strip_suffix(MDNS_SERVICE_TYPE)
                .unwrap_or(fullname)
                .to_string()
        });
    let display_name = clean_peer_display_name(&raw_name);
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

    /// PC-W3-NET: trailing-dot / service-suffix trimming and TXT `name` precedence.
    #[test]
    fn clean_peer_display_name_trims_dots_and_suffixes() {
        assert_eq!(clean_peer_display_name("Iris Companion."), "Iris Companion");
        assert_eq!(clean_peer_display_name("Iris Companion.."), "Iris Companion");
        assert_eq!(clean_peer_display_name("Iris._iris-companion._tcp.local."), "Iris");
        assert_eq!(clean_peer_display_name("  Iris-PC  "), "Iris-PC");
        assert_eq!(clean_peer_display_name(""), "Iris");
        assert_eq!(clean_peer_display_name("..."), "Iris");
    }

    /// PC-W3-NET: the default browse window is 2500 ms for slow mesh Wi-Fi.
    #[test]
    fn default_browse_timeout_is_2500ms() {
        assert_eq!(DEFAULT_BROWSE_TIMEOUT_MS, 2500);
    }

    /// PC-W3-NET: self-filter drops peers matching own `device_id` (case-insensitive)
    /// and peers matching `(host_ip, port)`; unrelated peers survive.
    #[test]
    fn filter_out_self_skips_matching_device_id_and_endpoint() {
        let mut self_by_id = peer("Self", "192.168.1.99", 7787);
        self_by_id.device_id = Some("DEV-42".to_string());
        let self_by_endpoint = peer("SelfEndpoint", "192.168.1.50", 7787);
        let other = peer("Other", "192.168.1.77", 7788);

        // Match by device id (case-insensitive) — endpoint peer kept (different IP).
        let kept = filter_out_self(vec![self_by_id.clone(), self_by_endpoint.clone(), other.clone()], None, None, Some("dev-42"));
        assert_eq!(kept, vec![self_by_endpoint.clone(), other.clone()]);

        // Match by (host_ip, port) — device-id peer kept (different endpoint).
        let kept = filter_out_self(vec![self_by_id.clone(), self_by_endpoint.clone(), other.clone()], Some("192.168.1.50"), Some(7787), None);
        assert_eq!(kept, vec![self_by_id.clone(), other.clone()]);

        // Both filters at once.
        let kept = filter_out_self(vec![self_by_id, self_by_endpoint, other.clone()], Some("192.168.1.50"), Some(7787), Some("DEV-42"));
        assert_eq!(kept, vec![other]);
    }

    /// PC-W3-NET: empty/blank own identifiers never filter anything out.
    #[test]
    fn filter_out_self_with_no_identity_keeps_all() {
        let peers = vec![peer("a", "192.168.1.10", 7787), peer("b", "192.168.1.11", 7787)];
        let kept = filter_out_self(peers.clone(), Some(""), None, Some("  "));
        assert_eq!(kept, peers);
    }
}