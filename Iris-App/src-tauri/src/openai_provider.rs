//! OpenAI-compatible inference provider for local servers (Basalt-Ada, Basalt, Strata).
//!
//! Provides model discovery, health probing, and streaming chat completions
//! via the OpenAI `/v1/chat/completions` API with SSE streaming support.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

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
    mut on_delta: impl FnMut(String) -> Result<(), String>,
    mut on_reasoning: impl FnMut(String) -> Result<(), String>,
    mut on_tool_calls: impl FnMut(Vec<Value>) -> Result<(), String>,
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

    let mut request_body = json!({
        "model": model,
        "messages": openai_messages,
        "stream": true,
    });

    if let Some(tools) = openai_tools {
        request_body["tools"] = serde_json::Value::Array(tools);
    }
    if let Some(temp) = temperature {
        request_body["temperature"] = json!(temp);
    }
    if let Some(limit) = max_tokens {
        request_body["max_tokens"] = json!(limit);
    }
    if let Some(effort) = reasoning_effort {
        request_body["reasoning_effort"] = json!(effort);
    }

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
    
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Stream error: {}", e))?;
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
        
        let arguments: Value = serde_json::from_str(&self.arguments)
            .unwrap_or_else(|_| json!({}));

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

/// Convert Iris message format to OpenAI chat message format.
///
/// Handles:
/// - Multimodal content (base64 images)
/// - Tool messages (role: "tool")
/// - Assistant messages with tool_calls
fn convert_messages_to_openai(messages: &[Value]) -> Result<Vec<Value>, String> {
    let mut openai_messages = Vec::new();

    for msg in messages {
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
                                if let Some(url) = part.get("image_url").and_then(Value::as_str) {
                                    content_parts.push(json!({
                                        "type": "image_url",
                                        "image_url": {
                                            "url": url,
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
            let mut content_parts = Vec::new();
            
            // Add text content first if present
            if let Some(text) = msg.get("content").and_then(Value::as_str) {
                content_parts.push(json!({
                    "type": "text",
                    "text": text,
                }));
            }

            // Add images
            for img in images {
                if let Some(base64_data) = img.as_str() {
                    content_parts.push(json!({
                        "type": "image_url",
                        "image_url": {
                            "url": format!("data:image/jpeg;base64,{}", base64_data),
                        }
                    }));
                }
            }

            if !content_parts.is_empty() {
                openai_msg["content"] = json!(content_parts);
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
            openai_function["parameters"] = params.clone();
        }

        openai_tools.push(json!({
            "type": "function",
            "function": openai_function,
        }));
    }

    Ok(openai_tools)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(content[1]["image_url"]["url"].as_str().unwrap().contains("base64encodedimage"));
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
        
        // Incomplete JSON falls back to empty object {} (graceful degradation)
        let value = acc.to_value().unwrap();
        assert_eq!(value["id"], "call_123");
        assert_eq!(value["function"]["name"], "test_tool");
        assert_eq!(value["function"]["arguments"], json!({})); // Incomplete JSON -> {}
        
        acc.arguments.push_str("\"value\"}");
        let value = acc.to_value().unwrap();
        assert_eq!(value["id"], "call_123");
        assert_eq!(value["function"]["name"], "test_tool");
        assert_eq!(value["function"]["arguments"]["key"], "value");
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