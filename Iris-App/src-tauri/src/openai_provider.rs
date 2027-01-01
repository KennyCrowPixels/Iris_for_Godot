//! OpenAI-compatible inference provider for local servers (Basalt-Ada, Basalt, Strata).
//!
//! Provides model discovery, health probing, and streaming chat completions
//! via the OpenAI `/v1/chat/completions` API with SSE streaming support.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};

/// Provider type discriminator for backwards-compatible routing.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProviderKind {
    /// Ollama native API (default for backwards compatibility)
    #[default]
    #[serde(rename = "ollama")]
    Ollama,
    /// OpenAI-compatible API (e.g., Basalt-Ada, Basalt, Strata at http://127.0.0.1:8080/v1)
    #[serde(rename = "openai_compatible")]
    OpenAiCompatible,
}

/// Configuration for an inference provider.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InferenceProviderConfig {
    /// Provider type (Ollama or OpenAI-compatible)
    #[serde(default)]
    pub kind: ProviderKind,
    /// Human-readable label for UI display
    pub label: String,
    /// Base URL for the API (e.g., "http://127.0.0.1:8080/v1")
    pub base_url: String,
    /// Optional API key for authenticated endpoints
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Selected model identifier when using OpenAI-compatible provider (e.g., "qwen4")
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_model: Option<String>,
}

impl Default for InferenceProviderConfig {
    fn default() -> Self {
        Self {
            kind: ProviderKind::Ollama,
            label: "Ollama".to_string(),
            base_url: "http://127.0.0.1:11434".to_string(),
            api_key: None,
            selected_model: None,
        }
    }
}

/// Result of a health probe with latency measurement.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HealthProbeResult {
    /// Whether the provider is reachable and healthy
    pub healthy: bool,
    /// Latency in milliseconds (None if unreachable)
    pub latency_ms: Option<u64>,
    /// Error message if unhealthy
    pub error: Option<String>,
}

/// Normalized model information from any provider.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiscoveredModel {
    /// Model identifier (e.g., "llama3.2", "gpt-4")
    pub id: String,
    /// Human-readable name (optional)
    pub name: Option<String>,
    /// Provider that discovered this model
    pub provider: ProviderKind,
}

/// Discover models from an OpenAI-compatible `/models` endpoint.
///
/// # Arguments
/// * `base_url` - Base URL (e.g., "http://127.0.0.1:8080/v1")
/// * `api_key` - Optional API key for authentication
///
/// # Returns
/// Normalized list of discovered models, or error string.
pub async fn discover_openai_models(
    base_url: &str,
    api_key: Option<&str>,
) -> Result<Vec<DiscoveredModel>, String> {
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let mut request = client.get(&url);
    if let Some(key) = api_key {
        request = request.bearer_auth(key);
    }

    let response = request
        .send()
        .await
        .map_err(|e| format!("Failed to fetch models: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("HTTP {} from /models endpoint", response.status()));
    }

    let body: Value = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse JSON response: {}", e))?;

    let models = body
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| "Response missing 'data' array".to_string())?;

    let discovered: Vec<DiscoveredModel> = models
        .iter()
        .filter_map(|model| {
            let id = model.get("id")?.as_str()?.to_string();
            let name = model.get("name").and_then(Value::as_str).map(String::from);
            Some(DiscoveredModel {
                id,
                name,
                provider: ProviderKind::OpenAiCompatible,
            })
        })
        .collect();

    Ok(discovered)
}

/// Probe health of an OpenAI-compatible provider.
///
/// Tries `/health` first, falls back to `/models` if not available.
///
/// # Arguments
/// * `base_url` - Base URL (e.g., "http://127.0.0.1:8080/v1")
/// * `api_key` - Optional API key for authentication
///
/// # Returns
/// HealthProbeResult with healthy status and latency.
pub async fn probe_openai_health(
    base_url: &str,
    api_key: Option<&str>,
) -> HealthProbeResult {
    let start = Instant::now();
    let base = base_url.trim_end_matches('/');

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return HealthProbeResult {
                healthy: false,
                latency_ms: None,
                error: Some(format!("Failed to build HTTP client: {}", e)),
            };
        }
    };

    // Try /health first
    let health_url = format!("{}/health", base);
    let mut request = client.get(&health_url);
    if let Some(key) = api_key {
        request = request.bearer_auth(key);
    }

    match request.send().await {
        Ok(response) if response.status().is_success() => {
            let latency = start.elapsed().as_millis() as u64;
            return HealthProbeResult {
                healthy: true,
                latency_ms: Some(latency),
                error: None,
            };
        }
        _ => {
            // Fall back to /models
            let models_url = format!("{}/models", base);
            let mut request = client.get(&models_url);
            if let Some(key) = api_key {
                request = request.bearer_auth(key);
            }

            match request.send().await {
                Ok(response) if response.status().is_success() => {
                    let latency = start.elapsed().as_millis() as u64;
                    HealthProbeResult {
                        healthy: true,
                        latency_ms: Some(latency),
                        error: None,
                    }
                }
                Ok(response) => HealthProbeResult {
                    healthy: false,
                    latency_ms: None,
                    error: Some(format!("HTTP {} from provider", response.status())),
                },
                Err(e) => HealthProbeResult {
                    healthy: false,
                    latency_ms: None,
                    error: Some(format!("Connection failed: {}", e)),
                },
            }
        }
    }
}

/// Stream chat completions from an OpenAI-compatible API.
///
/// Parses SSE `data: {...}` chunks and accumulates:
/// - Content deltas
/// - Reasoning content (if present)
/// - Tool calls (accumulated by index)
///
/// # Arguments
/// * `config` - Provider configuration
/// * `model` - Model identifier
/// * `messages` - Chat messages in Iris format (will be converted to OpenAI format)
/// * `tools` - Optional tool schemas in Iris format
/// * `on_delta` - Callback for content deltas
/// * `on_reasoning` - Callback for reasoning deltas
/// * `on_tool_calls` - Callback for completed tool calls
///
/// # Returns
/// Ok(()) on successful stream completion, or error string.
#[allow(clippy::too_many_arguments)]
pub async fn stream_openai_chat(
    config: &InferenceProviderConfig,
    model: &str,
    messages: &[Value],
    tools: Option<&[Value]>,
    temperature: Option<f64>,
    max_tokens: Option<usize>,
    reasoning_effort: Option<&str>,
    on_delta: impl FnMut(String) -> Result<(), String>,
    on_reasoning: impl FnMut(String) -> Result<(), String>,
    on_tool_calls: impl FnMut(Vec<Value>) -> Result<(), String>,
) -> Result<(), String> {
    // PC-W1A: existing callers keep the exact signature; default to no cancel
    // flag and a 90s idle timeout between SSE chunks.
    stream_openai_chat_cancellable(
        config,
        model,
        messages,
        tools,
        temperature,
        max_tokens,
        reasoning_effort,
        on_delta,
        on_reasoning,
        on_tool_calls,
        None,
        90,
    )
    .await
}

/// PC-W1A: cancellable streaming variant with an idle timeout.
///
/// Takes the same arguments as `stream_openai_chat` plus:
/// * `cancel_flag` - optional shared flag; when set, streaming aborts with `Err("Cancelled")`.
/// * `idle_timeout_secs` - max seconds to wait for any single SSE chunk before erroring.
#[allow(clippy::too_many_arguments)]
pub async fn stream_openai_chat_cancellable(
    config: &InferenceProviderConfig,
    model: &str,
    messages: &[Value],
    tools: Option<&[Value]>,
    temperature: Option<f64>,
    max_tokens: Option<usize>,
    reasoning_effort: Option<&str>,
    mut on_delta: impl FnMut(String) -> Result<(), String>,
    mut on_reasoning: impl FnMut(String) -> Result<(), String>,
    mut on_tool_calls: impl FnMut(Vec<Value>) -> Result<(), String>,
    cancel_flag: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    idle_timeout_secs: u64,
) -> Result<(), String> {
    let url = format!("{}/chat/completions", config.base_url.trim_end_matches('/'));
    
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300)) // 5 minute timeout for long streams
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    // Convert Iris messages to OpenAI format
    let openai_messages = convert_messages_to_openai(messages)?;
    
    // Convert tools only when non-empty (omit `tools: []` on direct-answer turns).
    let openai_tools = if let Some(tool_schemas) = tools.filter(|s| !s.is_empty()) {
        Some(convert_tools_to_openai(tool_schemas)?)
    } else {
        None
    };

    // Step 4.2d-1: Body construction extracted so the tool-turn presence_penalty=0.0
    // invariant is unit-testable without a live HTTP server.
    let request_body = build_openai_request_body(
        model,
        openai_messages,
        openai_tools,
        temperature,
        max_tokens,
        reasoning_effort,
    );

    let mut request = client.post(&url).json(&request_body);
    if let Some(key) = config.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
        request = request.bearer_auth(key);
    }

    let response = request
        .send()
        .await
        .map_err(|e| format!("Failed to send chat request: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("HTTP {} from chat/completions: {}", status, body));
    }

    // Stream SSE chunks
    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    let mut tool_calls_accumulator: Vec<ToolCallAccumulator> = Vec::new();

    use futures_util::StreamExt;
    use std::sync::atomic::Ordering;

    loop {
        // PC-W1A: honor cancellation before each chunk read.
        if let Some(flag) = &cancel_flag {
            if flag.load(Ordering::Relaxed) {
                return Err("Cancelled".into());
            }
        }

        // PC-W1A: idle timeout — abort if the server stalls between chunks.
        let chunk = match tokio::time::timeout(
            Duration::from_secs(idle_timeout_secs),
            stream.next(),
        )
        .await
        {
            Ok(Some(chunk)) => chunk.map_err(|e| format!("Stream error: {}", e))?,
            Ok(None) => break,
            Err(_) => {
                return Err(format!(
                    "Stream idle timeout: no data received for {} seconds",
                    idle_timeout_secs
                ));
            }
        };

        let text = String::from_utf8_lossy(&chunk);
        buffer.push_str(&text);

        // Process complete lines
        while let Some(newline_pos) = buffer.find('\n') {
            let line = buffer[..newline_pos].trim().to_string();
            buffer = buffer[newline_pos + 1..].to_string();

            if line.is_empty() {
                continue;
            }

            // Parse SSE data lines
            if let Some(data) = line.strip_prefix("data: ") {
                if data == "[DONE]" {
                    // Stream complete, emit any accumulated tool calls
                    let completed_tool_calls: Vec<Value> = tool_calls_accumulator
                        .iter()
                        .filter_map(|acc| acc.to_value())
                        .collect();
                    
                    if !completed_tool_calls.is_empty() {
                        on_tool_calls(completed_tool_calls)?;
                    }
                    return Ok(());
                }

                // Parse JSON chunk
                let chunk_json: Value = serde_json::from_str(data)
                    .map_err(|e| format!("Failed to parse SSE chunk: {}", e))?;

                // PC-W1A: surface server-side errors carried in the SSE payload.
                if let Some(err) = extract_sse_error_message(&chunk_json) {
                    return Err(err);
                }

                // PC-W1A: surface finish_reason == "error" (server aborted generation).
                if let Some(choice) = chunk_json.get("choices").and_then(|c| c.get(0)) {
                    if choice.get("finish_reason").and_then(Value::as_str) == Some("error") {
                        let detail = choice
                            .get("error_message")
                            .or_else(|| choice.get("message"))
                            .and_then(Value::as_str)
                            .unwrap_or("no detail provided");
                        return Err(format!(
                            "Server aborted generation (finish_reason: error): {}",
                            detail
                        ));
                    }
                }

                // Extract delta
                if let Some(delta) = chunk_json.get("choices").and_then(|c| c.get(0)).and_then(|c| c.get("delta")) {
                    // Content delta
                    if let Some(content) = delta.get("content").and_then(Value::as_str) {
                        if !content.is_empty() {
                            on_delta(content.to_string())?;
                        }
                    }

                    // Reasoning delta (OpenAI o1 models or compatible)
                    if let Some(reasoning) = delta.get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .and_then(Value::as_str) 
                    {
                        if !reasoning.is_empty() {
                            on_reasoning(reasoning.to_string())?;
                        }
                    }

                    // Tool calls delta
                    if let Some(tool_calls_delta) = delta.get("tool_calls").and_then(Value::as_array) {
                        for tool_call in tool_calls_delta {
                            let index = tool_call.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                            
                            // Ensure accumulator exists at this index
                            while tool_calls_accumulator.len() <= index {
                                tool_calls_accumulator.push(ToolCallAccumulator::new());
                            }

                            // Accumulate tool call parts
                            if let Some(id) = tool_call.get("id").and_then(Value::as_str) {
                                tool_calls_accumulator[index].id = Some(id.to_string());
                            }
                            
                            if let Some(function) = tool_call.get("function") {
                                if let Some(name) = function.get("name").and_then(Value::as_str) {
                                    tool_calls_accumulator[index].name = Some(name.to_string());
                                }
                                
                                if let Some(args) = function.get("arguments").and_then(Value::as_str) {
                                    tool_calls_accumulator[index].arguments.push_str(args);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // If we reach here without [DONE], emit any accumulated tool calls
    let completed_tool_calls: Vec<Value> = tool_calls_accumulator
        .iter()
        .filter_map(|acc| acc.to_value())
        .collect();
    
    if !completed_tool_calls.is_empty() {
        on_tool_calls(completed_tool_calls)?;
    }

    Ok(())
}

/// PC-W1A: Extract a human-readable error message from an SSE chunk JSON.
/// Handles top-level `"error"` field as either a string or an object with a `"message"` field.
pub fn extract_sse_error_message(chunk: &Value) -> Option<String> {
    let error = chunk.get("error")?;
    if let Some(msg) = error.as_str() {
        return Some(msg.to_string());
    }
    if let Some(obj) = error.as_object() {
        if let Some(msg) = obj.get("message").and_then(Value::as_str) {
            return Some(msg.to_string());
        }
        // Fall back to serializing the error object
        return serde_json::to_string(error).ok();
    }
    None
}

/// PC-W1A: Recursively sanitize integer-only JSON Schema keys in tool parameters.
///
/// OpenAI-compatible servers reject float values like `1.0` or negative values for
/// integer-only keys (`minItems`, `maxItems`, `minLength`, `maxLength`,
/// `minProperties`, `maxProperties`). This function:
/// - Coerces whole-number floats (e.g., `1.0` -> `1`)
/// - Coerces numeric digit strings (e.g., `"1"` -> `1`)
/// - Deletes invalid/negative/bool/non-integer values
fn sanitize_tool_schema(node: &mut Value) {
    const INT_KEYS: &[&str] = &[
        "minItems",
        "maxItems",
        "minLength",
        "maxLength",
        "minProperties",
        "maxProperties",
    ];

    match node {
        Value::Object(map) => {
            // Sanitize integer-only keys at this level
            for key in INT_KEYS {
                if let Some(val) = map.get_mut(*key) {
                    let sanitized = match val {
                        // Coerce whole-number floats (1.0 -> 1)
                        Value::Number(n) if n.is_f64() => {
                            let f = n.as_f64().unwrap();
                            if f.fract() == 0.0 && f >= 0.0 {
                                Some(json!(f as u64))
                            } else {
                                None
                            }
                        }
                        // Keep valid unsigned integers
                        Value::Number(n) if n.is_u64() => Some(val.clone()),
                        // Coerce numeric digit strings ("1" -> 1)
                        Value::String(s) => {
                            if let Ok(n) = s.parse::<u64>() {
                                Some(json!(n))
                            } else {
                                None
                            }
                        }
                        // Delete bool, negative, non-integer values
                        _ => None,
                    };

                    match sanitized {
                        Some(v) => {
                            *val = v;
                        }
                        None => {
                            map.remove(*key);
                        }
                    }
                }
            }

            // Recurse into child schemas. For "properties" / "$defs" / "definitions" /
            // "patternProperties", skip INT_KEYS on the map itself (so a property named
            // "minItems" is preserved), but DO recurse into each entry's sub-schema.
            for (k, v) in map.iter_mut() {
                if matches!(k.as_str(), "properties" | "patternProperties" | "$defs" | "definitions") {
                    if let Value::Object(entries) = v {
                        for sub_schema in entries.values_mut() {
                            sanitize_tool_schema(sub_schema);
                        }
                    }
                } else {
                    sanitize_tool_schema(v);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                sanitize_tool_schema(item);
            }
        }
        _ => {}
    }
}

/// Accumulator for streaming tool calls by index.
struct ToolCallAccumulator {
    id: Option<String>,
    name: Option<String>,
    arguments: String,
}

impl ToolCallAccumulator {
    fn new() -> Self {
        Self {
            id: None,
            name: None,
            arguments: String::new(),
        }
    }

    fn to_value(&self) -> Option<Value> {
        let name = self.name.as_ref()?;
        let id = self.id.as_ref()?;

        let arguments: Value = match serde_json::from_str::<Value>(&self.arguments) {
            Ok(value) => value,
            // Wave 1 PC Part B: never silently swallow truncated/malformed streamed
            // tool-call arguments into `{}`. Emit an explicit marker so the executor
            // can return a clear tool error instead of tripping missing-path or
            // fake "File exists" errors from empty arguments.
            Err(_) if self.arguments.trim().is_empty() => json!({}),
            Err(_) => json!({
                "__malformed_tool_args": true,
                "__raw_excerpt": self.arguments.chars().take(200).collect::<String>(),
            }),
        };

        Some(json!({
            "id": id,
            "type": "function",
            "function": {
                "name": name,
                "arguments": arguments,
            }
        }))
    }
}

/// Wave 1 PC Part B: true when accumulated tool-call arguments carry the
/// malformed-JSON marker emitted by `ToolCallAccumulator::to_value`.
pub fn is_malformed_tool_arguments(arguments: &Value) -> bool {
    arguments
        .get("__malformed_tool_args")
        .and_then(Value::as_bool)
        == Some(true)
}

/// Convert Iris message format to OpenAI chat message format.
///
/// Handles:
/// - Multimodal content (base64 images)
/// - Tool messages (role: "tool")
/// - Assistant messages with tool_calls
/// Detect the MIME type of a base64 image by inspecting its decoded magic bytes.
/// Returns "image/png", "image/jpeg", "image/webp", or defaults to "image/jpeg".
fn detect_image_mime(base64_data: &str) -> &'static str {
    // Strip any existing data URL prefix if present.
    let raw = base64_data.trim();
    let raw = if let Some(rest) = raw.strip_prefix("data:") {
        match rest.find(',') {
            Some(idx) => &raw[idx + 1..],
            None => raw,
        }
    } else {
        raw
    };

    // Decode just enough bytes to check magic numbers.
    // PNG: 89 50 4E 47
    // JPEG: FF D8 FF
    // WEBP: 52 49 46 46 ... 57 45 42 50 (RIFF....WEBP)
    let bytes = match BASE64_STANDARD.decode(raw) {
        Ok(b) => b,
        Err(_) => return "image/jpeg", // Default fallback
    };

    if bytes.len() >= 4 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 {
        "image/png"
    } else if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        "image/jpeg"
    } else if bytes.len() >= 12 && bytes[0] == b'R' && bytes[1] == b'I' && bytes[2] == b'F' && bytes[3] == b'F'
        && bytes[8] == b'W' && bytes[9] == b'E' && bytes[10] == b'B' && bytes[11] == b'P' {
        "image/webp"
    } else {
        "image/jpeg" // Default fallback
    }
}

/// Wrap raw base64 (or pass through existing data URL) into a proper data:image/...;base64,... URL.
fn normalize_image_data_url(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.starts_with("data:image/") {
        // Already a data URL, pass through.
        return trimmed.to_string();
    }
    let mime = detect_image_mime(trimmed);
    format!("data:{mime};base64,{trimmed}")
}

fn convert_messages_to_openai(messages: &[Value]) -> Result<Vec<Value>, String> {
    let mut openai_messages = Vec::new();
    // Find the index of the last user message so we can omit prior image payloads.
    let last_user_idx = messages.iter().rposition(|m| m.get("role").and_then(Value::as_str) == Some("user"));

    for (idx, msg) in messages.iter().enumerate() {
        let role = msg.get("role").and_then(Value::as_str)
            .ok_or_else(|| "Message missing 'role' field".to_string())?;

        let mut openai_msg = json!({
            "role": role,
        });

        // Handle content (can be string or array for multimodal)
        if let Some(content) = msg.get("content") {
            if let Some(text) = content.as_str() {
                openai_msg["content"] = json!(text);
            } else if let Some(parts) = content.as_array() {
                // Multimodal content (text + images)
                let mut content_parts = Vec::new();
                for part in parts {
                    if let Some(part_type) = part.get("type").and_then(Value::as_str) {
                        match part_type {
                            "text" => {
                                if let Some(text) = part.get("text").and_then(Value::as_str) {
                                    content_parts.push(json!({
                                        "type": "text",
                                        "text": text,
                                    }));
                                }
                            }
                            "image_url" => {
                                // Handle BOTH string and nested {"url": "..."} forms.
                                let url_value = part.get("image_url");
                                let url_str = match url_value {
                                    Some(Value::String(s)) => Some(s.clone()),
                                    Some(Value::Object(obj)) => obj.get("url").and_then(Value::as_str).map(String::from),
                                    _ => None,
                                };
                                if let Some(url) = url_str {
                                    content_parts.push(json!({
                                        "type": "image_url",
                                        "image_url": {
                                            "url": normalize_image_data_url(&url),
                                        }
                                    }));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                if !content_parts.is_empty() {
                    openai_msg["content"] = json!(content_parts);
                }
            }
        }

        // Handle images field (Iris format: base64 strings)
        if let Some(images) = msg.get("images").and_then(Value::as_array) {
            // For non-final messages, omit image payloads and insert a placeholder.
            let is_final = last_user_idx == Some(idx);
            if !is_final && !images.is_empty() {
                // Replace content with text + omission notice.
                let mut content_parts = Vec::new();
                if let Some(text) = msg.get("content").and_then(Value::as_str) {
                    content_parts.push(json!({"type": "text", "text": text}));
                }
                content_parts.push(json!({
                    "type": "text",
                    "text": "[Prior image attachment omitted]"
                }));
                openai_msg["content"] = json!(content_parts);
            } else {
                let mut content_parts = Vec::new();

                // Add text content first if present
                if let Some(text) = msg.get("content").and_then(Value::as_str) {
                    content_parts.push(json!({
                        "type": "text",
                        "text": text,
                    }));
                }

                // Add images with proper MIME detection
                for img in images {
                    if let Some(base64_data) = img.as_str() {
                        let data_url = normalize_image_data_url(base64_data);
                        content_parts.push(json!({
                            "type": "image_url",
                            "image_url": {
                                "url": data_url,
                            }
                        }));
                    }
                }

                if !content_parts.is_empty() {
                    openai_msg["content"] = json!(content_parts);
                }
            }
        }

        // Handle tool_calls (assistant messages)
        if let Some(tool_calls) = msg.get("tool_calls").and_then(Value::as_array) {
            let mut openai_tool_calls = Vec::new();
            for tc in tool_calls {
                if let Some(function) = tc.get("function") {
                    let name = function.get("name").and_then(Value::as_str);
                    let arguments = function.get("arguments").cloned().unwrap_or_else(|| json!({}));
                    
                    if let Some(name) = name {
                        openai_tool_calls.push(json!({
                            "id": tc.get("id").and_then(Value::as_str).unwrap_or(""),
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": if arguments.is_string() {
                                    arguments
                                } else {
                                    serde_json::Value::String(serde_json::to_string(&arguments).unwrap_or_else(|_| "{}".to_string()))
                                },
                            }
                        }));
                    }
                }
            }
            if !openai_tool_calls.is_empty() {
                openai_msg["tool_calls"] = json!(openai_tool_calls);
            }
        }

        // Handle tool_call_id (tool messages)
        if let Some(tool_call_id) = msg.get("tool_call_id").and_then(Value::as_str) {
            openai_msg["tool_call_id"] = json!(tool_call_id);
        }

        openai_messages.push(openai_msg);
    }

    Ok(openai_messages)
}

/// Convert Iris tool schemas to OpenAI tools format.
///
/// Iris format: `{ "type": "function", "function": { "name": "...", ... } }`
/// OpenAI format: `{ "type": "function", "function": { "name": "...", ... } }`
/// (Formats are compatible, but we validate and normalize)
fn convert_tools_to_openai(tools: &[Value]) -> Result<Vec<Value>, String> {
    let mut openai_tools = Vec::new();

    for tool in tools {
        let function = tool.get("function")
            .ok_or_else(|| "Tool missing 'function' field".to_string())?;

        let name = function.get("name").and_then(Value::as_str)
            .ok_or_else(|| "Tool function missing 'name' field".to_string())?;

        let description = function.get("description").and_then(Value::as_str);
        let parameters = function.get("parameters");

        let mut openai_function = json!({
            "name": name,
        });

        if let Some(desc) = description {
            openai_function["description"] = json!(desc);
        }

        if let Some(params) = parameters {
            // PC-W1A: sanitize cloned parameters so integer-only JSON Schema keys
            // (minItems/maxItems/minLength/maxLength/minProperties/maxProperties)
            // carry true integers — OpenAI-compatible servers reject 1.0 or "1".
            let mut sanitized_params = params.clone();
            sanitize_tool_schema(&mut sanitized_params);
            openai_function["parameters"] = sanitized_params;
        }

        openai_tools.push(json!({
            "type": "function",
            "function": openai_function,
        }));
    }

    Ok(openai_tools)
}

/// Step 4.2d-1: Build the exact JSON request body sent to `/chat/completions`.
/// Extracted from `stream_openai_chat` so the tool-turn `presence_penalty: 0.0`
/// invariant is unit-testable without a live HTTP server.
pub fn build_openai_request_body(
    model: &str,
    openai_messages: Vec<Value>,
    openai_tools: Option<Vec<Value>>,
    temperature: Option<f64>,
    max_tokens: Option<usize>,
    reasoning_effort: Option<&str>,
) -> Value {
    let mut request_body = json!({
        "model": model,
        "messages": openai_messages,
        "stream": true,
    });

    if let Some(tools) = openai_tools {
        request_body["tools"] = serde_json::Value::Array(tools);
        // Step 4.2d-1: Explicit presence_penalty=0 on tool turns (mirrors the Ollama 4.2c-6 fix).
        // Server-side presence-penalty defaults on OpenAI-compatible servers (e.g. Basalt) can
        // strip repeated JSON keys like `path`/`query` from generated tool arguments; forcing 0.0
        // here makes the intent explicit in the serialized payload regardless of caller defaults.
        request_body["presence_penalty"] = json!(0.0);
    }
    if let Some(temp) = temperature {
        request_body["temperature"] = json!(temp);
    }
    // Step 4.1b: Tool-call sampling hygiene — presence_penalty is clamped to 0.0 whenever a
    // tools payload is active (non-zero values make models abandon or mangle native tool_calls).
    // On prose turns (no tools) the caller's default is preserved by simply not setting it here;
    // if the caller ever passes one through, clamp it deterministically for tool turns.
    if request_body.get("tools").is_some() {
        if let Some(penalty) = request_body.get("presence_penalty").and_then(Value::as_f64) {
            let _ = penalty; // user default acknowledged; overwritten below for tool turns
        }
        request_body["presence_penalty"] = json!(0.0);
    }
    if let Some(limit) = max_tokens {
        request_body["max_tokens"] = json!(limit);
    }
    if let Some(effort) = reasoning_effort {
        request_body["reasoning_effort"] = json!(effort);
    }
    request_body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_presence_penalty_zero_when_tools_present() {
        // Step 4.2d-1: tool turns must serialize presence_penalty: 0.0 explicitly.
        let tools = vec![json!({"type": "function", "function": {"name": "project_files"}})];
        let body = build_openai_request_body(
            "qwen4",
            vec![json!({"role": "user", "content": "hi"})],
            Some(tools),
            Some(0.2),
            Some(1024),
            None,
        );
        assert_eq!(body["presence_penalty"], json!(0.0), "tool turns must force presence_penalty=0.0");
        assert!(body.get("tools").is_some(), "tools payload attached");
    }

    #[test]
    fn test_presence_penalty_absent_on_prose_turns() {
        // Prose turns (no tools) must NOT carry an explicit presence_penalty.
        let body = build_openai_request_body(
            "qwen4",
            vec![json!({"role": "user", "content": "hi"})],
            None,
            Some(0.6),
            None,
            None,
        );
        assert!(body.get("presence_penalty").is_none(), "prose turns keep caller defaults");
    }

    #[test]
    fn test_provider_kind_serialization() {
        let ollama = ProviderKind::Ollama;
        let json = serde_json::to_string(&ollama).unwrap();
        assert_eq!(json, "\"ollama\"");

        let openai = ProviderKind::OpenAiCompatible;
        let json = serde_json::to_string(&openai).unwrap();
        assert_eq!(json, "\"openai_compatible\"");
    }

    #[test]
    fn test_provider_kind_deserialization() {
        let ollama: ProviderKind = serde_json::from_str("\"ollama\"").unwrap();
        assert_eq!(ollama, ProviderKind::Ollama);

        let openai: ProviderKind = serde_json::from_str("\"openai_compatible\"").unwrap();
        assert_eq!(openai, ProviderKind::OpenAiCompatible);
    }

    #[test]
    fn test_inference_provider_config_default() {
        let config = InferenceProviderConfig::default();
        assert_eq!(config.kind, ProviderKind::Ollama);
        assert_eq!(config.label, "Ollama");
        assert_eq!(config.base_url, "http://127.0.0.1:11434");
        assert!(config.api_key.is_none());
    }

    #[test]
    fn test_inference_provider_config_backwards_compatibility() {
        // Test that old config without 'kind' field deserializes correctly
        let json = r#"{"label":"Ollama","base_url":"http://127.0.0.1:11434"}"#;
        let config: InferenceProviderConfig = serde_json::from_str(json).unwrap();
        assert_eq!(config.kind, ProviderKind::Ollama);
    }

    #[test]
    fn test_convert_messages_text_only() {
        let messages = vec![
            json!({"role": "user", "content": "Hello"}),
            json!({"role": "assistant", "content": "Hi there!"}),
        ];

        let result = convert_messages_to_openai(&messages).unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0]["role"], "user");
        assert_eq!(result[0]["content"], "Hello");
        assert_eq!(result[1]["role"], "assistant");
        assert_eq!(result[1]["content"], "Hi there!");
    }

    #[test]
    fn test_convert_messages_with_images() {
        let messages = vec![
            json!({
                "role": "user",
                "content": "What's in this image?",
                "images": ["base64encodedimage"]
            }),
        ];

        let result = convert_messages_to_openai(&messages).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["role"], "user");
        
        let content = result[0]["content"].as_array().unwrap();
        assert_eq!(content.len(), 2);
        assert_eq!(content[0]["type"], "text");
        assert_eq!(content[0]["text"], "What's in this image?");
        assert_eq!(content[1]["type"], "image_url");
        // Raw base64 gets wrapped into a data URL with detected MIME (defaults to jpeg).
        let url = content[1]["image_url"]["url"].as_str().unwrap();
        assert!(url.starts_with("data:image/"));
        assert!(url.contains(";base64,"));
        assert!(url.ends_with("base64encodedimage"));
    }

    #[test]
    fn test_convert_messages_nested_image_url_object() {
        // image_url may arrive as a nested {"url": "..."} object, not just a string.
        let messages = vec![
            json!({
                "role": "user",
                "content": [
                    {"type": "text", "text": "describe"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,ABC"}},
                ]
            }),
        ];

        let result = convert_messages_to_openai(&messages).unwrap();
        assert_eq!(result.len(), 1);
        let content = result[0]["content"].as_array().unwrap();
        assert_eq!(content.len(), 2);
        assert_eq!(content[1]["type"], "image_url");
        assert_eq!(content[1]["image_url"]["url"], "data:image/png;base64,ABC");
    }

    #[test]
    fn test_convert_messages_prior_images_omitted() {
        // Images on non-final messages are replaced with [Prior image attachment omitted].
        let messages = vec![
            json!({"role": "user", "content": "old question", "images": ["aaa"]}),
            json!({"role": "assistant", "content": "old answer"}),
            json!({"role": "user", "content": "new question", "images": ["bbb"]}),
        ];

        let result = convert_messages_to_openai(&messages).unwrap();
        assert_eq!(result.len(), 3);

        // First (historical) message: text + omission notice, no image payload.
        let first = result[0]["content"].as_array().unwrap();
        assert_eq!(first.len(), 2);
        assert_eq!(first[0]["type"], "text");
        assert_eq!(first[0]["text"], "old question");
        assert_eq!(first[1]["type"], "text");
        assert_eq!(first[1]["text"], "[Prior image attachment omitted]");

        // Final user message: real image preserved.
        let last = result[2]["content"].as_array().unwrap();
        assert_eq!(last.len(), 2);
        assert_eq!(last[1]["type"], "image_url");
    }

    #[test]
    fn test_detect_image_mime_png_jpeg_webp() {
        // PNG magic: 89 50 4E 47 -> base64 "iVBORw0K"
        assert_eq!(detect_image_mime("iVBORw0KGgo="), "image/png");
        // JPEG magic: FF D8 FF -> base64 "/9j/4AAQ"
        assert_eq!(detect_image_mime("/9j/4AAQSkZJRg=="), "image/jpeg");
        // WEBP magic: RIFF....WEBP -> base64 "UklGR"
        assert_eq!(detect_image_mime("UklGRggAAABXRUJQVlA4WAIAAA=="), "image/webp");
        // Garbage falls back to jpeg.
        assert_eq!(detect_image_mime("not-valid-base64!!!"), "image/jpeg");
    }

    #[test]
    fn test_convert_messages_with_tool_calls() {
        let messages = vec![
            json!({
                "role": "assistant",
                "content": "Let me call a tool",
                "tool_calls": [{
                    "id": "call_123",
                    "function": {
                        "name": "test_tool",
                        "arguments": {"key": "value"}
                    }
                }]
            }),
        ];

        let result = convert_messages_to_openai(&messages).unwrap();
        assert_eq!(result.len(), 1);
        
        let tool_calls = result[0]["tool_calls"].as_array().unwrap();
        assert_eq!(tool_calls.len(), 1);
        assert_eq!(tool_calls[0]["id"], "call_123");
        assert_eq!(tool_calls[0]["function"]["name"], "test_tool");
    }

    #[test]
    fn test_convert_messages_tool_role() {
        let messages = vec![
            json!({
                "role": "tool",
                "content": "Tool result",
                "tool_call_id": "call_123"
            }),
        ];

        let result = convert_messages_to_openai(&messages).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["role"], "tool");
        assert_eq!(result[0]["tool_call_id"], "call_123");
    }

    #[test]
    fn test_convert_tools_valid() {
        let tools = vec![
            json!({
                "type": "function",
                "function": {
                    "name": "test_tool",
                    "description": "A test tool",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "arg1": {"type": "string"}
                        }
                    }
                }
            }),
        ];

        let result = convert_tools_to_openai(&tools).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["type"], "function");
        assert_eq!(result[0]["function"]["name"], "test_tool");
        assert_eq!(result[0]["function"]["description"], "A test tool");
    }

    #[test]
    fn test_tool_call_accumulator() {
        let mut acc = ToolCallAccumulator::new();
        acc.id = Some("call_123".to_string());
        acc.name = Some("test_tool".to_string());
        acc.arguments = "{\"key\": ".to_string();
        
        // Wave 1 PC Part B: incomplete JSON now emits an explicit malformed marker
        // (with a raw excerpt) instead of silently degrading to {}.
        let value = acc.to_value().unwrap();
        assert_eq!(value["id"], "call_123");
        assert_eq!(value["function"]["name"], "test_tool");
        assert_eq!(value["function"]["arguments"]["__malformed_tool_args"], json!(true));
        assert_eq!(value["function"]["arguments"]["__raw_excerpt"], json!("{\"key\": "));
        
        acc.arguments.push_str("\"value\"}");
        let value = acc.to_value().unwrap();
        assert_eq!(value["id"], "call_123");
        assert_eq!(value["function"]["name"], "test_tool");
        assert_eq!(value["function"]["arguments"]["key"], "value");
        assert!(value["function"]["arguments"].get("__malformed_tool_args").is_none());
    }

    // Wave 1 PC Part B: truncated streamed tool-call JSON must be flagged, not swallowed.
    #[test]
    fn test_tool_call_accumulator_truncated_json_emits_marker() {
        let mut acc = ToolCallAccumulator::new();
        acc.id = Some("call_999".to_string());
        acc.name = Some("write_file".to_string());
        acc.arguments = "{\"path\":\"a.rs\",\"content\":\"cut off".to_string();

        let value = acc.to_value().unwrap();
        let args = &value["function"]["arguments"];
        assert_eq!(args["__malformed_tool_args"], json!(true));
        assert_eq!(args["__raw_excerpt"], json!("{\"path\":\"a.rs\",\"content\":\"cut off"));
        assert!(is_malformed_tool_arguments(args));
    }

    // Wave 1 PC Part B: valid JSON parses normally and is never flagged.
    #[test]
    fn test_tool_call_accumulator_valid_json_parses_normally() {
        let mut acc = ToolCallAccumulator::new();
        acc.id = Some("call_1000".to_string());
        acc.name = Some("project_files".to_string());
        acc.arguments = "{\"action\":\"read\",\"path\":\"src/main.rs\"}".to_string();

        let value = acc.to_value().unwrap();
        let args = &value["function"]["arguments"];
        assert_eq!(args["action"], json!("read"));
        assert_eq!(args["path"], json!("src/main.rs"));
        assert!(!is_malformed_tool_arguments(args));
    }

    // Wave 1 PC Part B: truly empty arguments (no JSON emitted at all) stay {}.
    #[test]
    fn test_tool_call_accumulator_empty_arguments_stays_empty_object() {
        let mut acc = ToolCallAccumulator::new();
        acc.id = Some("call_1001".to_string());
        acc.name = Some("list_dir".to_string());
        acc.arguments = String::new();

        let value = acc.to_value().unwrap();
        assert_eq!(value["function"]["arguments"], json!({}));
    }

    // PC-W1A: schema sanitizer coerces whole-number floats and digit strings,
    // strips invalid values, and never touches nested "properties" maps.
    #[test]
    fn test_convert_tools_sanitizes_integer_schema_keys() {
        let tools = vec![json!({
            "type": "function",
            "function": {
                "name": "test_tool",
                "parameters": {
                    "type": "object",
                    "minItems": 1.0,
                    "maxItems": 2,
                    "minLength": "3",
                    "maxLength": -1,
                    "minProperties": true,
                    "properties": {
                        "minItems": 1.0,
                        "arg1": {"type": "string", "minItems": 1.5}
                    }
                }
            }
        })];

        let result = convert_tools_to_openai(&tools).unwrap();
        let params = &result[0]["function"]["parameters"];

        // 1.0 -> 1 (integer)
        assert_eq!(params["minItems"], json!(1));
        assert!(params["minItems"].is_u64());
        // valid integer preserved
        assert_eq!(params["maxItems"], json!(2));
        // "3" -> 3
        assert_eq!(params["minLength"], json!(3));
        // invalid values stripped
        assert!(params.get("maxLength").is_none());
        assert!(params.get("minProperties").is_none());
        // literal property named "minItems" stays untouched (scalar, not a schema object),
        // while nested property sub-schemas DO get sanitized (1.5 -> stripped).
        assert_eq!(params["properties"]["minItems"], json!(1.0));
        assert!(params["properties"]["arg1"].get("minItems").is_none());
    }

    #[test]
    fn test_convert_tools_sanitizes_nested_oneof_properties_min_items() {
        let tools = vec![json!({
            "type": "function",
            "function": {
                "name": "simulate_input",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "commands": {
                            "type": "array",
                            "items": {
                                "oneOf": [
                                    {
                                        "type": "object",
                                        "properties": {
                                            "actions": {
                                                "type": "array",
                                                "items": { "type": "string" },
                                                "minItems": 1.0
                                            }
                                        }
                                    }
                                ]
                            }
                        }
                    }
                }
            }
        })];

        let result = convert_tools_to_openai(&tools).unwrap();
        let min_items = &result[0]["function"]["parameters"]["properties"]["commands"]["items"]["oneOf"][0]["properties"]["actions"]["minItems"];
        assert_eq!(min_items, &json!(1));
        assert!(min_items.is_u64());
    }

    // PC-W1A: SSE error payload detection extracts the error string cleanly.
    #[test]
    fn test_extract_sse_error_message() {
        // String error
        let chunk = json!({"error": "context length exceeded"});
        assert_eq!(
            extract_sse_error_message(&chunk),
            Some("context length exceeded".to_string())
        );

        // Object error with message
        let chunk = json!({"error": {"message": "server overloaded", "type": "server_error"}});
        assert_eq!(
            extract_sse_error_message(&chunk),
            Some("server overloaded".to_string())
        );

        // No error field
        let chunk = json!({"choices": [{"delta": {"content": "hi"}}]});
        assert_eq!(extract_sse_error_message(&chunk), None);

        // finish_reason == "error" detection path
        let chunk = json!({
            "choices": [{"finish_reason": "error", "error_message": "aborted by guardrail"}]
        });
        let choice = chunk["choices"].get(0).unwrap();
        assert_eq!(choice["finish_reason"].as_str(), Some("error"));
        assert_eq!(
            choice["error_message"].as_str(),
            Some("aborted by guardrail")
        );
    }

    #[test]
    fn test_sse_chunk_parsing() {
        // Test that we can parse a typical SSE chunk
        let chunk = r#"{"choices":[{"delta":{"content":"Hello"}}]}"#;
        let parsed: Value = serde_json::from_str(chunk).unwrap();
        
        let content = parsed["choices"][0]["delta"]["content"].as_str();
        assert_eq!(content, Some("Hello"));
    }

    #[test]
    fn test_sse_chunk_with_tool_calls() {
        let chunk = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_123","function":{"name":"test","arguments":"{\"a\":"}}]}}]}"#;
        let parsed: Value = serde_json::from_str(chunk).unwrap();
        
        let tool_calls = parsed["choices"][0]["delta"]["tool_calls"].as_array().unwrap();
        assert_eq!(tool_calls.len(), 1);
        assert_eq!(tool_calls[0]["index"], 0);
        assert_eq!(tool_calls[0]["id"], "call_123");
    }
}