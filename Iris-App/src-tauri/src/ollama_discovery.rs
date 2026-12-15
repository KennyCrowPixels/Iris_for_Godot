//! Live Ollama discovery: list models actually installed on the user's
//! Ollama instance. Kept deliberately small and side-effect free except for
//! the single `list_ollama_models` command.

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
    raw.trim_end_matches('/').to_string()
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
}