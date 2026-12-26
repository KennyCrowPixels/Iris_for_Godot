//! Native Ollama `/api/chat` `tool_calls` bridge: JSON schema generation, message parsing,
//! and unsupported-tools fallback detection.

use serde_json::{json, Value};

/// Build the Ollama `/api/chat` `tools` payload from the currently enabled tool schemas.
///
/// Converts the tool schemas produced by [`agent_tools::catalog`] (or equivalent) into Ollama's
/// expected format:
/// ```json
/// { "type": "function", "function": { "name": "...", "description": "...", "parameters": { ... } } }
/// ```
///
/// Respects `SetupFlags` by only including tools that are currently enabled. If `consult_model`
/// is exposed to the executor, it is included as well.
pub fn build_ollama_tools_payload(tools: &[Value]) -> Vec<Value> {
    tools
        .iter()
        .filter_map(|schema| {
            let function = schema.get("function")?;
            let name = function.get("name")?.as_str()?;
            let description = function.get("description")?.as_str()?;
            let parameters = function.get("parameters")?;
            Some(json!({
                "type": "function",
                "function": {
                    "name": name,
                    "description": description,
                    "parameters": parameters
                }
            }))
        })
        .collect()
}

/// A parsed tool call from an Ollama `/api/chat` response message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedOllamaToolCall {
    /// Optional provider tool call ID (present on OpenAI-compatible servers like Basalt-Ada).
    pub id: Option<String>,
    /// The tool name (e.g. `"project_files"`).
    pub name: String,
    /// The arguments as a JSON value. Handles both object-typed `function.arguments` (Ollama
    /// native format) AND stringified JSON `function.arguments` (OpenAI-compat format).
    pub arguments: Value,
}

/// Parse `message.tool_calls[]` from an Ollama response, if present and non-empty.
///
/// Handles BOTH:
/// - Object-typed `function.arguments` (Ollama native format)
/// - Stringified JSON `function.arguments` (OpenAI-compat format)
///
/// Defaults cleanly to `{}` if missing/null.
pub fn parse_ollama_tool_calls(message: &Value) -> Vec<ParsedOllamaToolCall> {
    let Some(tool_calls) = message.get("tool_calls").and_then(Value::as_array) else {
        return Vec::new();
    };
    tool_calls
        .iter()
        .filter_map(|call| {
            let function = call.get("function")?;
            let id = call.get("id").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(String::from);
            let name = function.get("name")?.as_str()?.to_string();
            let arguments = match function.get("arguments") {
                Some(Value::Object(_)) => function["arguments"].clone(),
                Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_else(|_| json!({})),
                _ => json!({}),
            };
            Some(ParsedOllamaToolCall { id, name, arguments })
        })
        .collect()
}

/// Detect whether Ollama rejected the `tools` field (e.g. HTTP 400 containing
/// `"does not support tools"` or `"tools is not supported"` case-insensitively).
///
/// Returns `true` when the error indicates the model/backend does not support the `tools` field,
/// so the caller can fall back to JSON-text `AgentAction::from_response`.
pub fn is_tools_unsupported_error(status_code: u16, body: &str) -> bool {
    if status_code != 400 {
        return false;
    }
    let lower = body.to_lowercase();
    lower.contains("does not support tools") || lower.contains("tools is not supported")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_ollama_tools_payload_valid_entries() {
        let tools = vec![json!({
            "type": "function",
            "function": {
                "name": "project_files",
                "description": "List/search files",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string"}
                    }
                }
            }
        })];
        let payload = build_ollama_tools_payload(&tools);
        assert_eq!(payload.len(), 1);
        assert_eq!(payload[0]["type"], "function");
        assert_eq!(payload[0]["function"]["name"], "project_files");
        assert!(payload[0]["function"]["parameters"].is_object());
    }

    #[test]
    fn test_parse_ollama_tool_calls_object_typed_arguments() {
        let message = json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "function": {
                        "name": "project_files",
                        "arguments": {
                            "action": "read",
                            "path": "file.txt"
                        }
                    }
                }
            ]
        });
        let calls = parse_ollama_tool_calls(&message);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "project_files");
        assert_eq!(calls[0].arguments["action"], "read");
        assert_eq!(calls[0].arguments["path"], "file.txt");
    }

    #[test]
    fn test_parse_ollama_tool_calls_stringified_json_arguments() {
        let message = json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "function": {
                        "name": "project_files",
                        "arguments": "{\"action\":\"read\",\"path\":\"file.txt\"}"
                    }
                }
            ]
        });
        let calls = parse_ollama_tool_calls(&message);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "project_files");
        assert_eq!(calls[0].arguments["action"], "read");
    }

    #[test]
    fn test_parse_ollama_tool_calls_ignores_empty_or_absent() {
        let message1 = json!({
            "role": "assistant",
            "content": "Hello"
        });
        assert!(parse_ollama_tool_calls(&message1).is_empty());

        let message2 = json!({
            "role": "assistant",
            "content": "",
            "tool_calls": []
        });
        assert!(parse_ollama_tool_calls(&message2).is_empty());
    }

    #[test]
    fn test_is_tools_unsupported_error_detects_ollama_400() {
        assert!(is_tools_unsupported_error(400, "Error: model does not support tools"));
        assert!(is_tools_unsupported_error(400, "tools is not supported by this backend"));
        assert!(!is_tools_unsupported_error(400, "Invalid JSON in arguments"));
        assert!(!is_tools_unsupported_error(500, "Internal server error"));
    }
}