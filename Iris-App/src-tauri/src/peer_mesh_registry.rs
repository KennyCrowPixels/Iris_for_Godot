#![allow(dead_code)]
// PC-15 (pc/phase-c-prep): Standalone paired-device registry helpers for the
// Phase E peer mesh. Self-contained by design: no `crate::peer_mesh` dependency.
// Wired into controller_server.rs in Phase E.
//
// Security note: PairedDevice intentionally stores NO raw auth tokens. If a
// future variant carries credentials, route them through `safe_device_log_line`
// (or keep them behind `#[serde(skip_serializing)]`) so they never appear in
// Debug output or serialized logs.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// Trust classification for a paired peer machine.
/// Serialized as camelCase strings ("trusted", "verified", "untrusted").
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TrustMode {
    /// Fully trusted peer (owner-verified machine).
    Trusted,
    /// Trust established via handshake verification, revocable.
    Verified,
    /// Known peer but not allowed to receive mesh broadcasts.
    Untrusted,
}

/// A device paired into the local Iris peer mesh.
///
/// Contains NO raw auth tokens by design — see module header.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedDevice {
    /// Stable identifier for the paired device (used as registry key).
    pub id: String,
    /// Human-readable name shown in the UI.
    pub display_name: String,
    /// Base URL of the peer's controller endpoint (e.g. "http://192.168.1.20:7787").
    pub base_url: String,
    pub trust_mode: TrustMode,
    /// When false, the device is kept in the registry but excluded from mesh use.
    pub enabled: bool,
    /// Role ids this device may claim by default when joining a mesh session.
    pub default_role_ids: Vec<String>,
}

/// Liveness card broadcast by a peer machine over the mesh.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerHeartbeatCard {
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

/// Log-safe one-line summary of a paired device.
///
/// Never includes credential material; even if `PairedDevice` grows secret
/// fields later, this helper is the sanctioned way to log a device.
pub fn safe_device_log_line(device: &PairedDevice) -> String {
    format!(
        "paired_device id={} name='{}' url={} trust={} enabled={}",
        device.id, device.display_name, device.base_url,
        match device.trust_mode {
            TrustMode::Trusted => "trusted",
            TrustMode::Verified => "verified",
            TrustMode::Untrusted => "untrusted",
        },
        device.enabled,
    )
}

/// Pure local-user priority gate for mesh task handoff.
///
/// Returns `Err("busy_with_local_user")` when the peer should NOT accept mesh
/// work because the local human is the priority:
/// - DND mode is on, OR
/// - local user priority is enabled AND a local turn is currently active.
///
/// Otherwise returns `Ok(())`.
pub fn check_local_user_priority(
    local_user_priority: bool,
    dnd_mode: bool,
    local_turn_active: bool,
) -> Result<(), &'static str> {
    if dnd_mode || (local_user_priority && local_turn_active) {
        return Err("busy_with_local_user");
    }
    Ok(())
}

/// Load the paired-device registry from `path`.
///
/// A missing file yields an empty registry (first-run friendly).
/// Malformed JSON is surfaced as an error rather than silently dropped.
pub fn load_paired_devices_from(path: &Path) -> Result<Vec<PairedDevice>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("read paired-device registry failed: {e}"))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&raw)
        .map_err(|e| format!("parse paired-device registry failed: {e}"))
}

/// Insert or replace `device` (keyed by `id`) and persist the registry to `path`.
///
/// Creates parent directories as needed; writes pretty-printed JSON.
pub fn upsert_paired_device_to(
    path: &Path,
    device: &PairedDevice,
) -> Result<(), String> {
    let mut devices = load_paired_devices_from(path)?;
    match devices.iter_mut().find(|d| d.id == device.id) {
        Some(existing) => *existing = device.clone(),
        None => devices.push(device.clone()),
    }
    write_registry(path, &devices)
}

/// Remove the device with `id` from the registry at `path` and persist.
///
/// Returns `true` if a device was removed, `false` if the id was not present.
/// A missing file counts as "nothing to remove" and returns `Ok(false)`.
pub fn remove_paired_device_from(path: &Path, id: &str) -> Result<bool, String> {
    let mut devices = load_paired_devices_from(path)?;
    let before = devices.len();
    devices.retain(|d| d.id != id);
    if devices.len() == before {
        return Ok(false);
    }
    write_registry(path, &devices)?;
    Ok(true)
}

fn write_registry(path: &Path, devices: &[PairedDevice]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create registry dir failed: {e}"))?;
        }
    }
    let json = serde_json::to_string_pretty(devices)
        .map_err(|e| format!("serialize paired devices failed: {e}"))?;
    fs::write(path, json)
        .map_err(|e| format!("write paired-device registry failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_registry_path(tag: &str) -> std::path::PathBuf {
        let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut path = std::env::temp_dir();
        path.push(format!(
            "iris_peer_mesh_registry_{tag}_{}_{}.json",
            std::process::id(),
            n
        ));
        path
    }

    fn sample_device(id: &str) -> PairedDevice {
        PairedDevice {
            id: id.to_string(),
            display_name: format!("Iris @ {id}"),
            base_url: format!("http://127.0.0.1:778{}", id.len()),
            trust_mode: TrustMode::Verified,
            enabled: true,
            default_role_ids: vec!["builder".to_string(), "reviewer".to_string()],
        }
    }

    #[test]
    fn priority_gate_blocks_on_dnd() {
        assert_eq!(
            check_local_user_priority(false, true, false),
            Err("busy_with_local_user")
        );
        assert_eq!(
            check_local_user_priority(true, true, true),
            Err("busy_with_local_user")
        );
    }

    #[test]
    fn priority_gate_blocks_on_priority_and_active_turn() {
        assert_eq!(
            check_local_user_priority(true, false, true),
            Err("busy_with_local_user")
        );
    }

    #[test]
    fn priority_gate_allows_other_combinations() {
        assert_eq!(check_local_user_priority(false, false, false), Ok(()));
        // Priority on but no active turn -> allowed.
        assert_eq!(check_local_user_priority(true, false, false), Ok(()));
        // Active turn but priority off -> allowed.
        assert_eq!(check_local_user_priority(false, false, true), Ok(()));
    }

    #[test]
    fn load_missing_file_is_empty() {
        let path = temp_registry_path("missing");
        let devices = load_paired_devices_from(&path).unwrap();
        assert!(devices.is_empty());
    }

    #[test]
    fn upsert_then_load_roundtrip() {
        let path = temp_registry_path("upsert");
        let _ = fs::remove_file(&path);
        upsert_paired_device_to(&path, &sample_device("alpha")).unwrap();
        let mut devices = load_paired_devices_from(&path).unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].id, "alpha");

        // Upsert same id replaces, does not duplicate.
        let mut updated = sample_device("alpha");
        updated.display_name = "Renamed".to_string();
        upsert_paired_device_to(&path, &updated).unwrap();
        devices = load_paired_devices_from(&path).unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].display_name, "Renamed");

        // Second device appends.
        upsert_paired_device_to(&path, &sample_device("beta")).unwrap();
        devices = load_paired_devices_from(&path).unwrap();
        assert_eq!(devices.len(), 2);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn remove_device_reports_presence() {
        let path = temp_registry_path("remove");
        let _ = fs::remove_file(&path);
        upsert_paired_device_to(&path, &sample_device("gamma")).unwrap();

        assert!(!remove_paired_device_from(&path, "nope").unwrap());
        assert!(remove_paired_device_from(&path, "gamma").unwrap());
        assert!(load_paired_devices_from(&path).unwrap().is_empty());

        // Missing file: nothing to remove, no panic.
        let _ = fs::remove_file(&path);
        assert!(!remove_paired_device_from(&path, "gamma").unwrap());
    }

    #[test]
    fn serde_uses_camel_case_and_no_token_fields() {
        let json = serde_json::to_string(&sample_device("delta")).unwrap();
        assert!(json.contains("\"display_name\"") || json.contains("\"displayName\""));
        assert!(json.contains("displayName"));
        assert!(json.contains("defaultRoleIds"));
        assert!(!json.contains("token"));

        let card = PeerHeartbeatCard {
            device_id: "delta".to_string(),
            display_name: "Iris @ delta".to_string(),
            base_url: "http://127.0.0.1:7785".to_string(),
            trust_mode: TrustMode::Trusted,
            last_seen_unix_ms: 1_700_000_000_000,
            online: true,
            active_task_id: Some("task-42".to_string()),
        };
        let card_json = serde_json::to_string(&card).unwrap();
        assert!(card_json.contains("lastSeenUnixMs"));
        assert!(card_json.contains("activeTaskId"));
        assert!(card_json.contains("\"trusted\""));
    }

    #[test]
    fn debug_output_has_no_secret_like_fields() {
        let dbg = format!("{:?}", sample_device("epsilon"));
        assert!(dbg.contains("PairedDevice"));
        assert!(!dbg.to_lowercase().contains("token"));
    }

    #[test]
    fn safe_log_line_is_single_line_and_secret_free() {
        let line = safe_device_log_line(&sample_device("zeta"));
        assert!(!line.contains('\n'));
        assert!(line.contains("id=zeta"));
        assert!(!line.to_lowercase().contains("token"));
    }
}