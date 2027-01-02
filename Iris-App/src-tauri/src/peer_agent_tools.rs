#![allow(dead_code)]

// PC-W3B (mission/pc-wave3-autopilot): Autonomous peer-agent tools,
// trust/hop-limit gating, and 409 busy backoff over the existing peer-mesh API.
//
// Security note: bearer tokens are read locally from `paired_device_tokens.json`
// and sent in Authorization headers, NEVER logged or returned to the model.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::Manager;

use crate::peer_mesh_client::{
    check_hop_budget, fetch_peer_card, fetch_peer_snapshot, normalize_base_url,
};
use crate::peer_mesh_registry::{load_paired_devices_from, PairedDevice, TrustMode};

/// Maximum autonomous peer-to-peer delegation hops before stopping loops.
pub const MAX_PEER_HOPS: u8 = 6;

/// HTTP header carried on peer-delegated turns to prevent runaway ping-pong.
pub const HOP_COUNT_HEADER: &str = "X-Iris-Hop-Count";

fn paired_devices_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("paired_devices.json");
    if let Some(parent) = base.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    Ok(base)
}

fn paired_device_tokens_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("paired_device_tokens.json");
    if let Some(parent) = base.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    Ok(base)
}

fn load_devices(app: &tauri::AppHandle) -> Result<Vec<PairedDevice>, String> {
    let path = paired_devices_path(app)?;
    load_paired_devices_from(&path)
}

fn load_tokens(app: &tauri::AppHandle) -> HashMap<String, String> {
    let Ok(path) = paired_device_tokens_path(app) else {
        return HashMap::new();
    };
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Enforce the peer delegation hop limit.
pub fn check_hop_limit(current_hop_count: u8) -> Result<u8, String> {
    check_hop_budget(current_hop_count, MAX_PEER_HOPS)
}

/// Enforce trust policy before delegating mutating work to a peer.
/// `Untrusted` (UI: Read Only) may inspect status/snapshots but cannot be delegated tasks.
pub fn check_delegation_trust(trust_mode: TrustMode, mutating: bool) -> Result<(), String> {
    if mutating && trust_mode == TrustMode::Untrusted {
        return Err(
            "Peer trust mode is Read Only (untrusted); change it in Workspace -> Devices before delegating tasks."
                .into(),
        );
    }
    Ok(())
}

/// Resolve a peer device by exact `id` or case-insensitive `display_name`.
pub fn resolve_peer_target<'a>(
    devices: &'a [PairedDevice],
    name_or_id: &str,
) -> Result<&'a PairedDevice, String> {
    let needle = name_or_id.trim();
    if needle.is_empty() {
        return Err("peer must not be empty".into());
    }
    let needle_lower = needle.to_lowercase();
    devices
        .iter()
        .find(|d| d.id == needle)
        .or_else(|| {
            devices
                .iter()
                .find(|d| d.display_name.trim().to_lowercase() == needle_lower)
        })
        .ok_or_else(|| format!("No paired device found matching '{needle}'"))
}

/// Compact 1-line summary of enabled paired devices for system prompt injection.
/// Returns `None` when no paired devices are enabled so solo users see zero clutter.
pub fn format_enabled_peers_hint(app: &tauri::AppHandle) -> Option<String> {
    let devices = load_devices(app).ok()?;
    let enabled: Vec<String> = devices
        .into_iter()
        .filter(|d| d.enabled)
        .map(|d| {
            let mode = match d.trust_mode {
                TrustMode::Trusted => "delegated_autopilot",
                TrustMode::Verified => "ask_locally",
                TrustMode::Untrusted => "read_only",
            };
            format!("{} (id={}, mode={})", d.display_name, d.id, mode)
        })
        .collect();
    if enabled.is_empty() {
        None
    } else {
        Some(format!(
            " Paired Iris peers (use peer_status / peer_get_snapshot / peer_delegate_task / peer_job_status / peer_cancel_job): {}.",
            enabled.join("; ")
        ))
    }
}

fn http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("peer HTTP client unavailable: {e}"))
}

fn bearer_headers(token: &str) -> Result<reqwest::header::HeaderMap, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    let val = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| "Invalid bearer token format for peer device".to_string())?;
    headers.insert(reqwest::header::AUTHORIZATION, val);
    Ok(headers)
}

/// Fetch heartbeat status card(s) for one peer or all enabled paired devices.
pub async fn peer_status(app: &tauri::AppHandle, peer: Option<&str>) -> Result<Value, String> {
    let devices = load_devices(app)?;
    let tokens = load_tokens(app);
    let targets: Vec<&PairedDevice> = match peer.filter(|p| !p.trim().is_empty()) {
        Some(name_or_id) => vec![resolve_peer_target(&devices, name_or_id)?],
        None => devices.iter().filter(|d| d.enabled).collect(),
    };
    if targets.is_empty() {
        return Ok(json!({ "peers": [], "note": "No enabled paired Iris devices." }));
    }
    let mut out = Vec::with_capacity(targets.len());
    for dev in targets {
        let token = tokens.get(&dev.id).map(|t| t.trim()).unwrap_or("");
        if token.is_empty() {
            out.push(json!({
                "id": dev.id,
                "displayName": dev.display_name,
                "online": false,
                "error": "No stored bearer token for this device."
            }));
            continue;
        }
        match tokio::time::timeout(
            Duration::from_secs(10),
            fetch_peer_card(&dev.base_url, token),
        )
        .await
        {
            Ok(Ok(mut card)) => {
                if let Some(obj) = card.as_object_mut() {
                    obj.entry("id".to_string()).or_insert_with(|| json!(dev.id));
                    obj.insert("online".to_string(), json!(true));
                }
                out.push(card);
            }
            Ok(Err(e)) => out.push(json!({
                "id": dev.id,
                "displayName": dev.display_name,
                "online": false,
                "error": e
            })),
            Err(_) => out.push(json!({
                "id": dev.id,
                "displayName": dev.display_name,
                "online": false,
                "error": "Timed out after 10s"
            })),
        }
    }
    Ok(json!({ "peers": out }))
}

/// Fetch an on-demand live execution snapshot from a paired peer.
pub async fn peer_get_snapshot(
    app: &tauri::AppHandle,
    peer: &str,
    tab_id: Option<u32>,
) -> Result<Value, String> {
    let devices = load_devices(app)?;
    let dev = resolve_peer_target(&devices, peer)?;
    let tokens = load_tokens(app);
    let token = tokens.get(&dev.id).map(|t| t.trim()).unwrap_or("");
    if token.is_empty() {
        return Err(format!("No stored bearer token for '{}'", dev.display_name));
    }
    tokio::time::timeout(
        Duration::from_secs(10),
        fetch_peer_snapshot(&dev.base_url, token, tab_id),
    )
    .await
    .map_err(|_| "Peer snapshot timed out after 10s".to_string())?
}

/// Build the camelCase JSON payload expected by `controller_server::TurnRequest`.
fn build_turn_request_body(input: &str) -> Value {
    json!({ "input": input, "networkAllowed": false })
}

/// Delegate a task to a paired Iris peer with hop-count & trust gating and 409 backoff.
pub async fn peer_delegate_task(
    app: &tauri::AppHandle,
    peer: &str,
    objective: &str,
    tab_id: Option<u32>,
    branch: Option<&str>,
    current_hop_count: u8,
) -> Result<Value, String> {
    let objective = objective.trim();
    if objective.is_empty() {
        return Err("objective must not be empty".into());
    }
    let devices = load_devices(app)?;
    let dev = resolve_peer_target(&devices, peer)?;
    if !dev.enabled {
        return Err(format!("Peer '{}' is disabled.", dev.display_name));
    }
    check_delegation_trust(dev.trust_mode, true)?;
    let next_hop = check_hop_limit(current_hop_count)?;
    let tokens = load_tokens(app);
    let token = tokens.get(&dev.id).map(|t| t.trim()).unwrap_or("");
    if token.is_empty() {
        return Err(format!("No stored bearer token for '{}'", dev.display_name));
    }
    let base = normalize_base_url(&dev.base_url);
    let headers = bearer_headers(token)?;
    let client = http_client(15)?;

    let target_tab_id = match tab_id {
        Some(id) => id,
        None => {
            let create_res = client
                .post(format!("{base}/v1/chats"))
                .headers(headers.clone())
                .json(&json!({ "title": format!("Delegated: {}", objective.chars().take(60).collect::<String>()) }))
                .send()
                .await
                .map_err(|e| format!("Failed to create peer chat tab: {e}"))?;
            if create_res.status() == reqwest::StatusCode::CONFLICT {
                return Ok(json!({
                    "busy": true,
                    "status": 409,
                    "peer": dev.display_name,
                    "reason": "busy_with_local_user",
                    "advice": "Do not retry immediately; the peer is busy or in Do Not Disturb mode."
                }));
            }
            if !create_res.status().is_success() {
                return Err(format!(
                    "Peer chat creation rejected with HTTP {}",
                    create_res.status()
                ));
            }
            let created: Value = create_res
                .json()
                .await
                .map_err(|e| format!("Invalid peer chat creation JSON: {e}"))?;
            extract_created_tab_id(&created)
                .ok_or_else(|| "Peer did not return a tabId when creating a chat".to_string())?
        }
    };

    let input = match branch.filter(|b| !b.trim().is_empty()) {
        Some(b) => format!("[Delegated task · branch {b} · hop {next_hop}/{MAX_PEER_HOPS}]\n{objective}"),
        None => format!("[Delegated task · hop {next_hop}/{MAX_PEER_HOPS}]\n{objective}"),
    };

    let res = client
        .post(format!("{base}/v1/chats/{target_tab_id}/turns"))
        .headers(headers)
        .header(HOP_COUNT_HEADER, next_hop.to_string())
        .json(&build_turn_request_body(&input))
        .send()
        .await
        .map_err(|e| format!("Peer turn request failed: {e}"))?;

    let status = res.status();
    if status == reqwest::StatusCode::CONFLICT {
        return Ok(json!({
            "busy": true,
            "status": 409,
            "peer": dev.display_name,
            "tabId": target_tab_id,
            "reason": "busy_with_local_user",
            "advice": "Peer is busy with a local turn or Do Not Disturb. Back off and do not retry immediately."
        }));
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("Peer rejected turn with HTTP 429 (hop count limit reached).".into());
    }
    let raw_body = res
        .text()
        .await
        .map_err(|e| format!("Failed reading peer turn response: {e}"))?;
    if !status.is_success() {
        let detail = raw_body.trim().chars().take(240).collect::<String>();
        return Err(if detail.is_empty() {
            format!("Peer delegation rejected with HTTP {status}")
        } else {
            format!("Peer delegation rejected with HTTP {status}: {detail}")
        });
    }
    let body: Value = serde_json::from_str(&raw_body)
        .map_err(|e| format!("Peer turn returned invalid JSON: {e}"))?;
    Ok(json!({
        "busy": false,
        "peer": dev.display_name,
        "tabId": body.get("tabId").cloned().unwrap_or_else(|| json!(target_tab_id)),
        "jobId": body.get("jobId").cloned().unwrap_or(Value::Null),
        "statusUrl": body.get("statusUrl").cloned().unwrap_or(Value::Null),
        "hopCount": next_hop
    }))
}

/// PC-R1A: extract the created tab id from a `POST /v1/chats` response body.
/// Checks `tabId`, `tab_id`, `id`, `/chat/tabId`, and `/chat/id` (in that order).
/// Returns `None` if no valid numeric tab id is found.
pub fn extract_created_tab_id(body: &Value) -> Option<u32> {
    body.get("tabId")
        .or_else(|| body.get("tab_id"))
        .or_else(|| body.get("id"))
        .or_else(|| body.pointer("/chat/tabId"))
        .or_else(|| body.pointer("/chat/id"))
        .and_then(|v| v.as_u64())
        .map(|n| n as u32)
}

/// Poll the status of a delegated peer job (`GET /v1/jobs/{job_id}`).
pub async fn peer_job_status(
    app: &tauri::AppHandle,
    peer: &str,
    job_id: &str,
) -> Result<Value, String> {
    let devices = load_devices(app)?;
    let dev = resolve_peer_target(&devices, peer)?;
    let tokens = load_tokens(app);
    let token = tokens.get(&dev.id).map(|t| t.trim()).unwrap_or("");
    if token.is_empty() {
        return Err(format!("No stored bearer token for '{}'", dev.display_name));
    }
    let url = format!("{}/v1/jobs/{}", normalize_base_url(&dev.base_url), job_id.trim());
    let res = http_client(10)?
        .get(&url)
        .headers(bearer_headers(token)?)
        .send()
        .await
        .map_err(|e| format!("Peer job status request failed: {e}"))?;
    let status = res.status();
    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("Peer job status returned invalid JSON: {e}"))?;
    if !status.is_success() {
        return Err(format!("Peer job status rejected with HTTP {status}"));
    }
    Ok(body)
}

/// Cancel an in-flight delegated peer job (`POST /v1/jobs/{job_id}/cancel`).
pub async fn peer_cancel_job(
    app: &tauri::AppHandle,
    peer: &str,
    job_id: &str,
) -> Result<Value, String> {
    let devices = load_devices(app)?;
    let dev = resolve_peer_target(&devices, peer)?;
    let tokens = load_tokens(app);
    let token = tokens.get(&dev.id).map(|t| t.trim()).unwrap_or("");
    if token.is_empty() {
        return Err(format!("No stored bearer token for '{}'", dev.display_name));
    }
    let url = format!(
        "{}/v1/jobs/{}/cancel",
        normalize_base_url(&dev.base_url),
        job_id.trim()
    );
    let res = http_client(10)?
        .post(&url)
        .headers(bearer_headers(token)?)
        .send()
        .await
        .map_err(|e| format!("Peer cancel request failed: {e}"))?;
    let status = res.status();
    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("Peer cancel returned invalid JSON: {e}"))?;
    if !status.is_success() {
        return Err(format!("Peer cancel rejected with HTTP {status}"));
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_devices() -> Vec<PairedDevice> {
        vec![
            PairedDevice {
                id: "dev_mac".into(),
                display_name: "Iris-Mac".into(),
                base_url: "http://192.168.4.33:1435".into(),
                trust_mode: TrustMode::Trusted,
                enabled: true,
                default_role_ids: vec![],
            },
            PairedDevice {
                id: "dev_ro".into(),
                display_name: "Iris-Observer".into(),
                base_url: "http://192.168.4.99:1435".into(),
                trust_mode: TrustMode::Untrusted,
                enabled: true,
                default_role_ids: vec![],
            },
        ]
    }

    #[test]
    fn hop_limit_allows_under_cap_and_rejects_at_cap() {
        assert_eq!(check_hop_limit(0).unwrap(), 1);
        assert_eq!(check_hop_limit(MAX_PEER_HOPS - 1).unwrap(), MAX_PEER_HOPS);
        assert!(check_hop_limit(MAX_PEER_HOPS).is_err());
        assert!(check_hop_limit(MAX_PEER_HOPS + 2).is_err());
    }

    #[test]
    fn delegation_trust_blocks_untrusted_only_when_mutating() {
        assert!(check_delegation_trust(TrustMode::Untrusted, true).is_err());
        assert!(check_delegation_trust(TrustMode::Untrusted, false).is_ok());
        assert!(check_delegation_trust(TrustMode::Verified, true).is_ok());
        assert!(check_delegation_trust(TrustMode::Trusted, true).is_ok());
    }

    #[test]
    fn turn_request_body_uses_camel_case_network_allowed() {
        let body = build_turn_request_body("hello");
        assert_eq!(body.get("input").and_then(Value::as_str), Some("hello"));
        assert_eq!(body.get("networkAllowed").and_then(Value::as_bool), Some(false));
        assert!(body.get("network_allowed").is_none());
    }

    #[test]
    fn resolve_peer_target_matches_id_and_case_insensitive_name() {
        let devices = sample_devices();
        assert_eq!(resolve_peer_target(&devices, "dev_mac").unwrap().display_name, "Iris-Mac");
        assert_eq!(resolve_peer_target(&devices, "iris-mac").unwrap().id, "dev_mac");
        assert!(resolve_peer_target(&devices, "unknown").is_err());
        assert!(resolve_peer_target(&devices, "   ").is_err());
    }

    /// PC-R1A: `extract_created_tab_id` covers all supported response shapes.
    #[test]
    fn extract_created_tab_id_covers_all_shapes() {
        assert_eq!(extract_created_tab_id(&json!({"id": 1001})), Some(1001));
        assert_eq!(extract_created_tab_id(&json!({"tabId": 1002})), Some(1002));
        assert_eq!(extract_created_tab_id(&json!({"tab_id": 1003})), Some(1003));
        assert_eq!(extract_created_tab_id(&json!({"chat": {"tabId": 1004}})), Some(1004));
        assert_eq!(extract_created_tab_id(&json!({"chat": {"id": 1005}})), Some(1005));
        // Priority: tabId wins over id when both present.
        assert_eq!(extract_created_tab_id(&json!({"tabId": 1, "id": 2})), Some(1));
    }

    /// PC-R1A: missing or non-numeric values return `None`.
    #[test]
    fn extract_created_tab_id_returns_none_for_missing_or_invalid() {
        assert_eq!(extract_created_tab_id(&json!({})), None);
        assert_eq!(extract_created_tab_id(&json!({"tabId": "not-a-number"})), None);
        assert_eq!(extract_created_tab_id(&json!({"id": null})), None);
        assert_eq!(extract_created_tab_id(&json!({"chat": {}})), None);
    }
}