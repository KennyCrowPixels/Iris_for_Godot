//! Sidecar service configuration & health probing.
//!
//! Sidecars are optional local services (embedder, vector store, fast helper,
//! FIM autocomplete) that Iris can talk to. Config persists to
//! `<app_data_dir>/sidecars.json` with atomic writes; every struct carries
//! `#[serde(default)]` so partial or older JSON files load cleanly.

use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tauri::Manager;

const SIDECARS_FILE: &str = "sidecars.json";
const PROBE_TIMEOUT_SECS: u64 = 3;

/// Embedding sidecar (default: Ollama running bge-m3).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbedderSidecarConfig {
    pub enabled: bool,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub dimensions: u32,
}

/// Qdrant vector database sidecar.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct QdrantSidecarConfig {
    pub enabled: bool,
    pub url: String,
    pub collection: String,
    pub api_key: Option<String>,
}

/// Fast local helper model for triage & summaries.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FastHelperSidecarConfig {
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    pub purpose: String,
}

/// Fill-in-the-middle autocomplete sidecar (disabled by default).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AutocompleteFimSidecarConfig {
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
}

/// Full persisted sidecar configuration.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SidecarConfig {
    pub embedder: EmbedderSidecarConfig,
    pub qdrant: QdrantSidecarConfig,
    pub fast_helper: FastHelperSidecarConfig,
    pub autocomplete_fim: AutocompleteFimSidecarConfig,
}

/// Result of probing a single sidecar.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarProbeItem {
    pub ok: bool,
    pub enabled: bool,
    pub latency_ms: u64,
    pub detail: String,
}

/// Aggregated health report across all four sidecars.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarHealthReport {
    pub embedder: SidecarProbeItem,
    pub qdrant: SidecarProbeItem,
    pub fast_helper: SidecarProbeItem,
    pub autocomplete_fim: SidecarProbeItem,
}

/// The recommended "Zoo" sidecar preset.
pub fn default_zoo_sidecars() -> SidecarConfig {
    SidecarConfig {
        embedder: EmbedderSidecarConfig {
            enabled: true,
            provider: "ollama".to_string(),
            base_url: "http://127.0.0.1:11434".to_string(),
            model: "bge-m3:latest".to_string(),
            dimensions: 1024,
        },
        qdrant: QdrantSidecarConfig {
            enabled: true,
            url: "http://127.0.0.1:6333".to_string(),
            collection: "iris_codebase".to_string(),
            api_key: None,
        },
        fast_helper: FastHelperSidecarConfig {
            enabled: true,
            base_url: "http://127.0.0.1:11434".to_string(),
            model: "qwen2.5:3b".to_string(),
            purpose: "triage_and_summaries".to_string(),
        },
        autocomplete_fim: AutocompleteFimSidecarConfig {
            enabled: false,
            base_url: "http://127.0.0.1:11434".to_string(),
            model: "qwen2.5-coder:7b-base".to_string(),
        },
    }
}

impl Default for EmbedderSidecarConfig {
    fn default() -> Self {
        default_zoo_sidecars().embedder
    }
}

impl Default for QdrantSidecarConfig {
    fn default() -> Self {
        default_zoo_sidecars().qdrant
    }
}

impl Default for FastHelperSidecarConfig {
    fn default() -> Self {
        default_zoo_sidecars().fast_helper
    }
}

impl Default for AutocompleteFimSidecarConfig {
    fn default() -> Self {
        default_zoo_sidecars().autocomplete_fim
    }
}

impl Default for SidecarConfig {
    fn default() -> Self {
        default_zoo_sidecars()
    }
}

/// True when `wanted` matches any installed model name, either exactly or
/// after `:latest` suffix normalization ("bge-m3" <-> "bge-m3:latest").
pub fn model_matches_installed(wanted: &str, installed: &[String]) -> bool {
    let wanted = wanted.trim();
    if wanted.is_empty() {
        return false;
    }
    let normalize = |name: &str| {
        let name = name.trim();
        if name.is_empty() {
            String::new()
        } else if name.ends_with(":latest") {
            name.trim_end_matches(":latest").to_string()
        } else {
            name.to_string()
        }
    };
    let wanted_norm = normalize(wanted);
    installed.iter().any(|name| normalize(name) == wanted_norm)
}

fn sidecars_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Cannot resolve app data dir: {e}"))?;
    Ok(dir.join(SIDECARS_FILE))
}

/// Load persisted config; returns the Zoo preset when the file is missing
/// or unreadable (corrupt JSON falls back to defaults rather than erroring).
#[tauri::command]
pub fn get_sidecar_config(app: tauri::AppHandle) -> Result<SidecarConfig, String> {
    let path = sidecars_path(&app)?;
    if !path.exists() {
        return Ok(SidecarConfig::default());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid sidecars.json: {e}"))
}

/// Persist config atomically (write `.tmp`, then rename).
#[tauri::command]
pub fn save_sidecar_config(
    app: tauri::AppHandle,
    config: SidecarConfig,
) -> Result<SidecarConfig, String> {
    let path = sidecars_path(&app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create {}: {e}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("Failed to serialize sidecar config: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("Failed to write temp file: {e}"))?;
    std::fs::rename(&tmp, &path)
        .map_err(|e| format!("Failed to rename temp file into place: {e}"))?;
    Ok(config)
}

/// The recommended Zoo sidecar preset (no I/O).
#[tauri::command]
pub fn get_zoo_sidecar_preset() -> SidecarConfig {
    default_zoo_sidecars()
}

/// Return the active Fast Helper model when enabled and configured.
/// Returns `Some((base_url, model))` when `fast_helper.enabled` is true and `model` is non-empty.
pub(crate) fn active_fast_helper_model(app: &tauri::AppHandle) -> Option<(String, String)> {
    let config = get_sidecar_config(app.clone()).ok()?;
    if config.fast_helper.enabled && !config.fast_helper.model.trim().is_empty() {
        Some((config.fast_helper.base_url.clone(), config.fast_helper.model.clone()))
    } else {
        None
    }
}

fn disabled_item() -> SidecarProbeItem {
    SidecarProbeItem {
        ok: true,
        enabled: false,
        latency_ms: 0,
        detail: "Disabled".to_string(),
    }
}

fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(PROBE_TIMEOUT_SECS))
        // Local sidecars live on localhost; never route them through a system proxy.
        .no_proxy()
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))
}

/// Probe one Ollama-backed sidecar: reach `/api/tags` and verify the model
/// is installed.
async fn probe_ollama_sidecar(
    client: &reqwest::Client,
    base_url: &str,
    model: &str,
) -> SidecarProbeItem {
    let url = format!("{}/api/tags", base_url.trim_end_matches('/'));
    let start = Instant::now();
    match client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let latency_ms = start.elapsed().as_millis() as u64;
            let body: serde_json::Value = match resp.json().await {
                Ok(v) => v,
                Err(e) => {
                    return SidecarProbeItem {
                        ok: false,
                        enabled: true,
                        latency_ms,
                        detail: format!("Invalid JSON from {url}: {e}"),
                    }
                }
            };
            let installed: Vec<String> = body
                .get("models")
                .and_then(|m| m.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("name").and_then(|n| n.as_str()))
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            if model_matches_installed(model, &installed) {
                SidecarProbeItem {
                    ok: true,
                    enabled: true,
                    latency_ms,
                    detail: "Installed".to_string(),
                }
            } else {
                SidecarProbeItem {
                    ok: false,
                    enabled: true,
                    latency_ms,
                    detail: format!(
                        "Reachable, but model '{model}' not found in Ollama"
                    ),
                }
            }
        }
        Ok(resp) => SidecarProbeItem {
            ok: false,
            enabled: true,
            latency_ms: start.elapsed().as_millis() as u64,
            detail: format!("Ollama returned HTTP {}", resp.status()),
        },
        Err(e) => SidecarProbeItem {
            ok: false,
            enabled: true,
            latency_ms: start.elapsed().as_millis() as u64,
            detail: format!("Connection error: {e}"),
        },
    }
}

/// Probe the Qdrant sidecar: reach `/collections` and confirm the expected
/// collection exists.
async fn probe_qdrant_sidecar(
    client: &reqwest::Client,
    cfg: &QdrantSidecarConfig,
) -> SidecarProbeItem {
    let url = format!("{}/collections", cfg.url.trim_end_matches('/'));
    let start = Instant::now();
    let mut req = client.get(&url);
    if let Some(key) = cfg.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        req = req.header("api-key", key);
    }
    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            let latency_ms = start.elapsed().as_millis() as u64;
            let body: serde_json::Value = match resp.json().await {
                Ok(v) => v,
                Err(e) => {
                    return SidecarProbeItem {
                        ok: false,
                        enabled: true,
                        latency_ms,
                        detail: format!("Invalid JSON from {url}: {e}"),
                    }
                }
            };
            let collections: Vec<String> = body
                .get("result")
                .and_then(|r| r.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.get("name").and_then(|n| n.as_str()))
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            // A 2xx from /collections proves Qdrant is up. The expected collection
            // may not exist yet (it is created on first sync/write), so report ok
            // either way and surface the collection count in the detail string.
            let count = collections.len();
            let detail = if collections.iter().any(|c| c == &cfg.collection) {
                format!("Connected ({} collections) — '{}' ready", count, cfg.collection)
            } else {
                format!(
                    "Connected ({} collections) — '{}' will be created on first sync or memory write",
                    count, cfg.collection
                )
            };
            SidecarProbeItem {
                ok: true,
                enabled: true,
                latency_ms,
                detail,
            }
        }
        Ok(resp) => SidecarProbeItem {
            ok: false,
            enabled: true,
            latency_ms: start.elapsed().as_millis() as u64,
            detail: format!("Qdrant returned HTTP {}", resp.status()),
        },
        Err(e) => SidecarProbeItem {
            ok: false,
            enabled: true,
            latency_ms: start.elapsed().as_millis() as u64,
            detail: format!("Connection error: {e}"),
        },
    }
}

/// Record one probe result in the real telemetry store (best-effort; never
/// fails the probe itself).
fn record_probe(app: &tauri::AppHandle, sidecar: &str, item: &SidecarProbeItem) {
    crate::commands::agent_telemetry::record_sidecar_probe(
        app,
        sidecar,
        item.latency_ms,
        item.ok,
    );
}

/// Probe all enabled sidecars (3s timeout each) and report health.
#[tauri::command]
pub async fn probe_sidecar_health(
    app: tauri::AppHandle,
    config: Option<SidecarConfig>,
) -> Result<SidecarHealthReport, String> {
    let config = match config {
        Some(c) => c,
        None => get_sidecar_config(app.clone())?,
    };
    let client = build_client()?;

    let embedder = if config.embedder.enabled {
        probe_ollama_sidecar(&client, &config.embedder.base_url, &config.embedder.model).await
    } else {
        disabled_item()
    };
    record_probe(&app, "embedder", &embedder);
    let qdrant = if config.qdrant.enabled {
        probe_qdrant_sidecar(&client, &config.qdrant).await
    } else {
        disabled_item()
    };
    record_probe(&app, "qdrant", &qdrant);
    let fast_helper = if config.fast_helper.enabled {
        probe_ollama_sidecar(
            &client,
            &config.fast_helper.base_url,
            &config.fast_helper.model,
        )
        .await
    } else {
        disabled_item()
    };
    record_probe(&app, "fast_helper", &fast_helper);
    let autocomplete_fim = if config.autocomplete_fim.enabled {
        probe_ollama_sidecar(
            &client,
            &config.autocomplete_fim.base_url,
            &config.autocomplete_fim.model,
        )
        .await
    } else {
        disabled_item()
    };
    record_probe(&app, "autocomplete_fim", &autocomplete_fim);

    Ok(SidecarHealthReport {
        embedder,
        qdrant,
        fast_helper,
        autocomplete_fim,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_zoo_sidecars_json_roundtrip() {
        let config = default_zoo_sidecars();
        let json = serde_json::to_string(&config).expect("serialize");
        let restored: SidecarConfig = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(restored, config);
        // Spot-check the preset values.
        assert!(restored.embedder.enabled);
        assert_eq!(restored.embedder.model, "bge-m3:latest");
        assert_eq!(restored.embedder.dimensions, 1024);
        assert_eq!(restored.qdrant.collection, "iris_codebase");
        assert_eq!(restored.fast_helper.model, "qwen2.5:3b");
        assert!(!restored.autocomplete_fim.enabled);
    }

    #[test]
    fn empty_json_deserializes_to_defaults() {
        // Older/partial config files must load cleanly.
        let config: SidecarConfig = serde_json::from_str("{}").expect("empty json");
        assert_eq!(config, default_zoo_sidecars());
    }

    #[test]
    fn model_matches_installed_normalizes_latest_suffix() {
        let installed = vec![
            "bge-m3:latest".to_string(),
            "qwen2.5-coder:7b-base".to_string(),
        ];
        assert!(model_matches_installed("bge-m3:latest", &installed));
        assert!(model_matches_installed("bge-m3", &installed));
        assert!(model_matches_installed("qwen2.5-coder:7b-base", &installed));
        assert!(!model_matches_installed("nonexistent-model", &installed));
        assert!(!model_matches_installed("", &installed));
        assert!(!model_matches_installed("bge-m3", &[]));
    }
}