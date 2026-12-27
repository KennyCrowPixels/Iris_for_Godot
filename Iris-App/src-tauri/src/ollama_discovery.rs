//! Live Ollama discovery: list models actually installed on the user's
//! Ollama instance. Kept deliberately small and side-effect free except for
//! the single `list_ollama_models` command.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

/// A single model as reported by `GET /api/tags`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OllamaInstalledModel {
    pub name: String,
    pub size_bytes: u64,
    pub parameter_size: Option<String>,
    pub quantization: Option<String>,
    pub modified_at: Option<String>,
}

/// Pure parser for the Ollama `/api/tags` payload. Extracts `models[]`
/// (`name`, `size`, `modified_at`, `details.parameter_size`,
/// `details.quantization_level`) sorted alphabetically by `name`.
pub fn parse_tags_response(body: &serde_json::Value) -> Vec<OllamaInstalledModel> {
    let mut models: Vec<OllamaInstalledModel> = body
        .get("models")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|entry| {
                    let name = entry.get("name")?.as_str()?.trim().to_string();
                    if name.is_empty() {
                        return None;
                    }
                    let details = entry.get("details");
                    Some(OllamaInstalledModel {
                        name,
                        size_bytes: entry
                            .get("size")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0),
                        parameter_size: details
                            .and_then(|d| d.get("parameter_size"))
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        quantization: details
                            .and_then(|d| d.get("quantization_level"))
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        modified_at: entry
                            .get("modified_at")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    models.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    models
}

/// Resolve the Ollama base URL: use `base_url` when non-empty after trim,
/// otherwise fall back to the persisted model config. Trailing `/` stripped.
fn resolve_base_url(app: &tauri::AppHandle, base_url: Option<String>) -> String {
    let raw = base_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| crate::commands::ollama_base_url(app));
    normalize_base_url(&raw)
}

/// List models installed on the user's Ollama instance.
#[tauri::command]
pub async fn list_ollama_models(
    app: tauri::AppHandle,
    base_url: Option<String>,
) -> Result<Vec<OllamaInstalledModel>, String> {
    let base = resolve_base_url(&app, base_url);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
    let resp = client
        .get(format!("{base}/api/tags"))
        .send()
        .await
        .map_err(|e| format!("Could not reach Ollama at {base}: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Ollama returned HTTP {} for {base}/api/tags",
            resp.status()
        ));
    }
    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid JSON from {base}/api/tags: {e}"))?;
    Ok(parse_tags_response(&body))
}

/// One-click model pull: streams `POST {base}/api/pull` progress frames and
/// emits Tauri event "ollama-pull-progress" with
/// `{ model, status, completed, total, percent, done, error }`.
/// Returns Ok("pulled") on completion or a clear Err(...) on failure.
#[tauri::command]
pub async fn pull_ollama_model(
    app: tauri::AppHandle,
    base_url: Option<String>,
    model: String,
) -> Result<String, String> {
    use tauri::Emitter;

    let model = model.trim().to_string();
    if model.is_empty() {
        return Err("Model name is empty".to_string());
    }
    let base = resolve_base_url(&app, base_url);
    // Large pulls can run for a long time; keep the connection alive but fail fast on connect.
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    let resp = client
        .post(format!("{base}/api/pull"))
        .json(&serde_json::json!({ "name": model, "stream": true }))
        .send()
        .await
        .map_err(|e| format!("Could not reach Ollama at {base}: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_else(|_| "<no body>".to_string());
        let _ = app.emit(
            "ollama-pull-progress",
            serde_json::json!({
                "model": model,
                "status": "error",
                "completed": 0u64,
                "total": 0u64,
                "percent": 0f64,
                "done": false,
                "error": format!("Ollama returned HTTP {status}: {text}"),
            }),
        );
        return Err(format!("Ollama returned HTTP {status} for {base}/api/pull: {text}"));
    }

    let mut stream = resp.bytes_stream();
    let mut buffer = String::new();
    let mut last_error: Option<String> = None;
    let mut saw_success = false;

    loop {
        let chunk = tokio::select! {
            chunk = stream.next() => chunk,
            _ = tokio::time::sleep(std::time::Duration::from_secs(7200)) => None,
        };
        let Some(chunk) = chunk else { break };
        let chunk = chunk.map_err(|e| format!("Pull stream error: {e}"))?;
        buffer.push_str(&String::from_utf8_lossy(&chunk));

        // Process newline-delimited JSON progress frames.
        while let Some(pos) = buffer.find('\n') {
            let line = buffer[..pos].trim().to_string();
            buffer.drain(..=pos);
            if line.is_empty() {
                continue;
            }
            let Ok(frame) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            let status = frame
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let completed = frame.get("completed").and_then(|v| v.as_u64()).unwrap_or(0);
            let total = frame.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
            let percent = if total > 0 {
                ((completed as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };
            let done = frame
                .get("done")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let frame_error = frame
                .get("error")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            if frame_error.is_some() {
                last_error = frame_error.clone();
            }
            if status.eq_ignore_ascii_case("success") {
                saw_success = true;
            }
            let _ = app.emit(
                "ollama-pull-progress",
                serde_json::json!({
                    "model": model,
                    "status": status,
                    "completed": completed,
                    "total": total,
                    "percent": percent,
                    "done": done,
                    "error": frame_error,
                }),
            );
        }
    }

    if let Some(err) = last_error {
        return Err(format!("Pull of {model} failed: {err}"));
    }
    if !saw_success {
        return Err(format!("Pull of {model} ended without a success frame"));
    }
    Ok("pulled".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_tags_response_extracts_and_sorts_models() {
        let body = json!({
            "models": [
                {
                    "name": "qwen2.5-coder:7b-base",
                    "size": 4_683_822_564u64,
                    "modified_at": "2025-11-02T10:00:00Z",
                    "details": {
                        "parameter_size": "7B",
                        "quantization_level": "Q4_0"
                    }
                },
                {
                    "name": "bge-m3:latest",
                    "size": 1_100_000_000u64,
                    "modified_at": "2025-10-01T08:00:00Z",
                    "details": {
                        "parameter_size": "568M",
                        "quantization_level": "F16"
                    }
                }
            ]
        });
        let models = parse_tags_response(&body);
        assert_eq!(models.len(), 2);
        // Sorted alphabetically by name.
        assert_eq!(models[0].name, "bge-m3:latest");
        assert_eq!(models[1].name, "qwen2.5-coder:7b-base");
        assert_eq!(models[0].size_bytes, 1_100_000_000);
        assert_eq!(models[0].parameter_size.as_deref(), Some("568M"));
        assert_eq!(models[0].quantization.as_deref(), Some("F16"));
        assert_eq!(
            models[0].modified_at.as_deref(),
            Some("2025-10-01T08:00:00Z")
        );
        assert_eq!(models[1].size_bytes, 4_683_822_564);
    }

    #[test]
    fn parse_tags_response_handles_empty_and_missing_fields() {
        // No "models" key at all.
        assert!(parse_tags_response(&json!({})).is_empty());
        // Empty models array.
        assert!(parse_tags_response(&json!({ "models": [] })).is_empty());
        // Entries missing optional fields degrade gracefully.
        let body = json!({
            "models": [
                { "name": "llama3:latest" },
                { "name": "  ", "size": 123 }
            ]
        });
        let models = parse_tags_response(&body);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, "llama3:latest");
        assert_eq!(models[0].size_bytes, 0);
        assert!(models[0].parameter_size.is_none());
        assert!(models[0].quantization.is_none());
        assert!(models[0].modified_at.is_none());
    }

    #[test]
    fn format_restart_status_counts_models() {
        assert_eq!(format_restart_status(0), "Ollama restarted and ready (0 models)");
        assert_eq!(format_restart_status(1), "Ollama restarted and ready (1 model)");
        assert_eq!(format_restart_status(42), "Ollama restarted and ready (42 models)");
    }

    #[test]
    fn normalize_base_url_strips_trailing_slashes() {
        assert_eq!(normalize_base_url("http://127.0.0.1:11434///"), "http://127.0.0.1:11434");
        assert_eq!(normalize_base_url("  http://localhost:11434/  "), "http://localhost:11434");
        assert_eq!(normalize_base_url(""), "");
    }
}

/// Format the human-readable status string returned after a successful Ollama restart.
fn format_restart_status(model_count: usize) -> String {
    let noun = if model_count == 1 { "model" } else { "models" };
    format!("Ollama restarted and ready ({} {})", model_count, noun)
}

/// Normalize a base URL by trimming whitespace and stripping trailing slashes.
fn normalize_base_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

/// Cleanly stop a running Ollama process, then relaunch it using Iris's environment.
/// Returns a status string on success or a clear error message.
#[tauri::command]
pub async fn restart_ollama_server(app: tauri::AppHandle) -> Result<String, String> {
    let base = crate::commands::ollama_base_url(&app);
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(2))
        .timeout(std::time::Duration::from_secs(4))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    // 1. Attempt a clean stop if Ollama is currently running.
    let already_online = client
        .get(format!("{}/api/version", base))
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false);

    if already_online {
        #[cfg(target_os = "macos")]
        {
            let _ = std::process::Command::new("pkill").arg("-x").arg("ollama").status();
        }
        #[cfg(target_os = "linux")]
        {
            let _ = std::process::Command::new("killall").arg("ollama").status();
        }
        #[cfg(target_os = "windows")]
        {
            let mut kill_cmd = std::process::Command::new("taskkill");
            crate::runtime_manager::apply_no_window(&mut kill_cmd);
            let _ = kill_cmd
                .args(["/IM", "ollama.exe", "/F"])
                .status();
        }

        // Give the process a moment to release the port.
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    }

    // 2. Launch Ollama cleanly using Iris's existing environment path.
    let mut serve = crate::commands::background_command(crate::commands::resolve_ollama_executable());
    serve
        .arg("serve")
        .env("OLLAMA_HOST", "127.0.0.1:11434")
        .env("OLLAMA_NUM_PARALLEL", "1");
    crate::commands::ollama_server_env(&mut serve, None)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not start Ollama: {e}. Check that Ollama is installed."))?;

    // 3. Poll /api/tags until ready (up to ~6 seconds).
    for _ in 0..20 {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        if let Ok(resp) = client.get(format!("{}/api/tags", base)).send().await {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<serde_json::Value>().await {
                    let models = parse_tags_response(&body);
                    return Ok(format_restart_status(models.len()));
                }
            }
        }
    }

    Err("Ollama did not become ready after restart. Check its installation and whether another service owns port 11434.".into())
}