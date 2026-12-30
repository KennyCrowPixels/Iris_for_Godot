#![allow(dead_code)]
// Wired into agent_executor.rs in Phase C/E

use serde::{Deserialize, Serialize};

/// Lightweight tool metadata used for lean selection so the model never has to
/// carry full JSON schemas for every MCP tool in a 32K context window.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSummary {
    pub name: String,
    pub description: String,
    pub category: String,
}

/// Result of a lean selection pass: the tools kept, how many were dropped,
/// and which ones were dropped (sorted for determinism).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolSelectionResult {
    pub selected: Vec<McpToolSummary>,
    pub omitted_count: usize,
    pub omitted_names: Vec<String>,
}

const STOP_WORDS: &[&str] = &[
    "the", "and", "for", "with", "this", "that", "from", "into", "a", "an", "of", "on", "in", "to",
    "is", "are",
];

/// Split free text into meaningful lowercase tokens (ASCII alphanumeric +
/// underscore), keeping tokens >= 2 chars and dropping common stop words.
pub fn tokenize_tool_query(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    for raw in text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
        let lower = raw.to_ascii_lowercase();
        if lower.len() < 2 {
            continue;
        }
        if STOP_WORDS.contains(&lower.as_str()) {
            continue;
        }
        tokens.push(lower);
    }
    tokens
}

/// Map a tool name/description into a concise category bucket.
pub fn infer_tool_category(name: &str, description: &str) -> String {
    let haystack = format!("{} {}", name.to_ascii_lowercase(), description.to_ascii_lowercase());
    let has = |kw: &str| haystack.contains(kw);

    if has("screenshot") || has("capture") || has("screen") {
        "screenshot".to_string()
    } else if has("audio") || has("midi") || has("sound") || has("music") {
        "audio_midi".to_string()
    } else if has("script") || has("gdscript") || has("code") || has("edit") {
        "script".to_string()
    } else if has("scene") || has("node") || has("godot") || has("tree") {
        "scene".to_string()
    } else if has("project") || has("file") || has("repo") || has("folder") {
        "project".to_string()
    } else if has("debug") || has("error") || has("log") || has("crash") || has("inspect") {
        "debug".to_string()
    } else {
        "general".to_string()
    }
}

/// Select a lean subset of tools:
/// - Tools matching `pinned_names` are always kept first (deduplicated by name,
///   order preserved), even when `pinned.len() > max_tools`.
/// - Remaining tools are scored by token matches: name (weight 3), category
///   (weight 2), description (weight 1). Ties break by ascending name.
/// - `max_tools == 0` returns all tools without dropping any.
pub fn select_relevant_mcp_tools(
    tools: &[McpToolSummary],
    query: &str,
    pinned_names: &[&str],
    max_tools: usize,
) -> ToolSelectionResult {
    if max_tools == 0 {
        return ToolSelectionResult {
            selected: tools.to_vec(),
            omitted_count: 0,
            omitted_names: Vec::new(),
        };
    }

    // Pinned tools first, deduplicated by name, preserving input order.
    let mut selected: Vec<McpToolSummary> = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    for tool in tools {
        if pinned_names.contains(&tool.name.as_str()) && !seen.contains(&tool.name.as_str()) {
            seen.push(tool.name.as_str());
            selected.push(tool.clone());
        }
    }

    // Score the rest.
    let tokens = tokenize_tool_query(query);
    let mut scored: Vec<(i64, String, McpToolSummary)> = Vec::new();
    for tool in tools {
        if seen.contains(&tool.name.as_str()) {
            continue;
        }
        let name_l = tool.name.to_ascii_lowercase();
        let cat_l = tool.category.to_ascii_lowercase();
        let desc_l = tool.description.to_ascii_lowercase();
        let mut score: i64 = 0;
        for token in &tokens {
            if name_l.contains(token.as_str()) {
                score += 3;
            }
            if cat_l.contains(token.as_str()) {
                score += 2;
            }
            if desc_l.contains(token.as_str()) {
                score += 1;
            }
        }
        scored.push((score, tool.name.clone(), tool.clone()));
    }
    // Deterministic: descending score, then ascending name.
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let remaining_slots = max_tools.saturating_sub(selected.len());
    let mut omitted: Vec<McpToolSummary> = Vec::new();
    for (idx, (_, _, tool)) in scored.into_iter().enumerate() {
        if idx < remaining_slots {
            selected.push(tool);
        } else {
            omitted.push(tool);
        }
    }

    let mut omitted_names: Vec<String> = omitted.into_iter().map(|t| t.name).collect();
    omitted_names.sort();
    let omitted_count = omitted_names.len();

    ToolSelectionResult {
        selected,
        omitted_count,
        omitted_names,
    }
}

/// Single-line hint for the model when tools were truncated, or `None` when
/// nothing was omitted. Lists up to 12 omitted names.
pub fn format_omitted_tools_hint(result: &ToolSelectionResult) -> Option<String> {
    if result.omitted_count == 0 {
        return None;
    }
    let shown: Vec<&str> = result
        .omitted_names
        .iter()
        .take(12)
        .map(|s| s.as_str())
        .collect();
    let mut hint = format!(
        "{} additional tool(s) available — use describe_tool or list_project_tools to inspect: {}",
        result.omitted_count,
        shown.join(", ")
    );
    if result.omitted_count > shown.len() {
        hint.push_str(", ...");
    }
    Some(hint)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str, description: &str, category: &str) -> McpToolSummary {
        McpToolSummary {
            name: name.to_string(),
            description: description.to_string(),
            category: category.to_string(),
        }
    }

    #[test]
    fn pinned_tool_survives_small_budget_with_zero_overlap() {
        let tools = vec![
            tool("read_file", "reads a file", "project"),
            tool("take_screenshot", "captures the screen", "screenshot"),
            tool("roll_dice", "rolls dice", "general"),
        ];
        let result = select_relevant_mcp_tools(&tools, "zzz quantum flux", &["roll_dice"], 2);
        assert_eq!(result.selected[0].name, "roll_dice");
        assert!(result.selected.iter().any(|t| t.name == "roll_dice"));
        assert_eq!(result.selected.len(), 2);
        assert_eq!(result.omitted_count, 1);
        assert_eq!(result.omitted_names, vec!["take_screenshot".to_string()]);
    }

    #[test]
    fn godot_screenshot_query_ranks_screenshot_and_scene_tools() {
        let tools = vec![
            tool("take_screenshot", "capture the running game window", "screenshot"),
            tool("get_scene_tree", "list scene nodes", "scene"),
            tool("edit_shader", "write a shader file", "script"),
            tool("list_nodes", "enumerate godot nodes", "scene"),
            tool("play_midi", "play a midi file", "audio_midi"),
        ];
        let result = select_relevant_mcp_tools(
            &tools,
            "take a screenshot of the running scene",
            &[],
            2,
        );
        let names: Vec<&str> = result.selected.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names[0], "take_screenshot");
        assert_eq!(names[1], "get_scene_tree");
        assert_eq!(result.omitted_count, 3);
    }

    #[test]
    fn deterministic_tie_break_and_zero_budget_passthrough() {
        let tools = vec![
            tool("zebra_tool", "does zebra things", "general"),
            tool("alpha_tool", "does alpha things", "general"),
            tool("mid_tool", "does mid things", "general"),
        ];
        // All scores are 0 (no token overlap) -> tie broken by ascending name.
        let result = select_relevant_mcp_tools(&tools, "", &[], 2);
        let names: Vec<&str> = result.selected.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["alpha_tool", "mid_tool"]);
        assert_eq!(result.omitted_names, vec!["zebra_tool".to_string()]);

        // max_tools == 0 returns everything.
        let all = select_relevant_mcp_tools(&tools, "anything", &[], 0);
        assert_eq!(all.selected.len(), 3);
        assert_eq!(all.omitted_count, 0);
        assert!(all.omitted_names.is_empty());
    }

    #[test]
    fn omitted_hint_none_when_full_and_names_when_truncated() {
        let tools = vec![
            tool("alpha_tool", "alpha", "general"),
            tool("beta_tool", "beta", "general"),
        ];
        let full = select_relevant_mcp_tools(&tools, "", &[], 0);
        assert!(format_omitted_tools_hint(&full).is_none());

        let truncated = select_relevant_mcp_tools(&tools, "", &[], 1);
        let hint = format_omitted_tools_hint(&truncated).expect("hint expected");
        assert!(hint.contains("1 additional tool(s)"));
        assert!(hint.contains("beta_tool"));
        assert!(hint.contains("describe_tool"));
        assert!(hint.contains("list_project_tools"));
    }

    #[test]
    fn tokenize_drops_stop_words_and_short_tokens() {
        let tokens = tokenize_tool_query("Take a screenshot of THE running scene!");
        assert_eq!(tokens, vec!["take", "screenshot", "running", "scene"]);
    }

    #[test]
    fn infer_category_buckets() {
        assert_eq!(infer_tool_category("take_screenshot", "capture screen"), "screenshot");
        assert_eq!(infer_tool_category("midi_play", "play audio"), "audio_midi");
        assert_eq!(infer_tool_category("edit_script", "write gdscript code"), "script");
        assert_eq!(infer_tool_category("scene_tree", "godot nodes"), "scene");
        assert_eq!(infer_tool_category("repo_files", "project files"), "project");
        assert_eq!(infer_tool_category("debug_log", "error logs"), "debug");
        assert_eq!(infer_tool_category("mystery", "unknown"), "general");
    }
}