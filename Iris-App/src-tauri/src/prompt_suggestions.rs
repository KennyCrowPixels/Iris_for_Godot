#![allow(dead_code)]
// Wired into commands.rs in Phase C
//
// PC-5: Standalone Smart Prompt Suggestions module.
// Builds a suggestion prompt for the main LLM, parses its NDJSON / JSON-array /
// fenced-JSON response into `SuggestedPrompt` chips (streaming-friendly, one
// chip per completed line), and provides a thread-safe per-tab preemption
// registry so a new user turn can instantly cancel a background suggestion call.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

/// One suggested next-prompt chip.
///
/// `kind` is one of: `"setup" | "next_step" | "verify"`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedPrompt {
    pub id: String,
    pub label: String,
    pub prompt: String,
    pub kind: String,
}

/// Everything the suggestion prompt is grounded in.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SuggestionContext {
    pub is_empty_chat: bool,
    pub project_name: Option<String>,
    pub project_map_summary: Option<String>,
    pub is_mostly_empty_project: bool,
    pub has_arch_docs: bool,
    pub irisweb_notes: Vec<String>,
    pub last_turn_summary: Option<String>,
}

/// Builds the instruction sent to the main LLM asking for up to 3 concise,
/// high-value next prompts as newline-delimited JSON objects so the caller can
/// stream chips 1-by-1 as each line completes.
pub fn build_suggestion_prompt(ctx: &SuggestionContext) -> String {
    let mut out = String::new();

    out.push_str(
        "You are Iris's smart prompt suggester. Propose up to 3 concise, high-value \
         follow-up prompts the user could send next.",
    );
    out.push('\n');
    out.push_str(
        "Respond ONLY with newline-delimited JSON objects, one per line, no prose, \
         no code fences. Each line must be exactly: \
         {\"label\":\"...\",\"prompt\":\"...\",\"kind\":\"setup|next_step|verify\"}. \
         \"label\" is a short chip title (max 6 words); \"prompt\" is the full prompt text; \
         \"kind\" is one of \"setup\", \"next_step\", or \"verify\".",
    );
    out.push('\n');

    if ctx.is_empty_chat {
        // Empty chat: bias suggestions #1-#2 toward setting the project up for success.
        if !ctx.has_arch_docs || ctx.is_mostly_empty_project {
            out.push_str(
                "This is a brand-new conversation. Suggestion #1 and #2 must bias toward \
                 setting the project up for success: e.g. analyzing the project and \
                 proposing architecture/rules docs, or auditing the current state and \
                 recommending the best first milestone. Use kind \"setup\" for those.",
            );
            out.push('\n');
        } else {
            out.push_str(
                "This is a brand-new conversation. Suggestion #1 and #2 should orient the \
                 user toward the most valuable first steps for this project.",
            );
            out.push('\n');
        }
        if let Some(name) = ctx.project_name.as_deref() {
            out.push_str(&format!("Project name: {name}\n"));
        }
        if let Some(map) = ctx.project_map_summary.as_deref() {
            out.push_str(&format!("Project map summary: {map}\n"));
        }
    } else {
        // Reply 2+: bias toward concrete, personalized follow-ups grounded in the
        // last turn, project map, and IrisWeb notes.
        out.push_str(
            "Suggestions must be concrete, personalized follow-ups grounded in the \
             context below. Use kind \"next_step\" for continuations and \"verify\" for \
             checks/tests.",
        );
        out.push('\n');
        if let Some(summary) = ctx.last_turn_summary.as_deref() {
            out.push_str(&format!("Last turn summary: {summary}\n"));
        }
        if let Some(map) = ctx.project_map_summary.as_deref() {
            out.push_str(&format!("Project map summary: {map}\n"));
        }
        if !ctx.irisweb_notes.is_empty() {
            out.push_str("IrisWeb notes:\n");
            for note in &ctx.irisweb_notes {
                out.push_str(&format!("- {note}\n"));
            }
        }
    }

    out.push_str(
        "Keep each prompt under 30 words. Output at most 3 lines of JSON. Nothing else.",
    );
    out
}

/// Parses one NDJSON line (or a stripped fenced-array fragment) into a
/// `SuggestedPrompt`. Returns `None` for blank/invalid lines or prompts that
/// trim to empty. `index` seeds the stable per-position chip id.
pub fn parse_suggestion_line(line: &str, index: usize) -> Option<SuggestedPrompt> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Tolerate fence markers and array punctuation mixed into NDJSON lines.
    let cleaned = trimmed
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let cleaned = cleaned.trim_start_matches('[').trim_end_matches(']').trim();
    let cleaned = cleaned.trim_start_matches(',').trim_end_matches(',').trim();
    if cleaned.is_empty() || cleaned == "null" {
        return None;
    }
    #[derive(Deserialize)]
    struct Raw {
        #[serde(default)]
        label: String,
        #[serde(default)]
        prompt: String,
        #[serde(default)]
        kind: String,
    }
    let raw: Raw = serde_json::from_str(cleaned).ok()?;
    let prompt = raw.prompt.trim().to_string();
    if prompt.is_empty() {
        return None;
    }
    let label = raw.label.trim().to_string();
    let kind = raw.kind.trim().to_string();
    let kind = if kind.is_empty() {
        "next_step".to_string()
    } else {
        kind
    };
    Some(SuggestedPrompt {
        id: format!("sugg-{index}"),
        label: if label.is_empty() {
            prompt.chars().take(48).collect()
        } else {
            label
        },
        prompt,
        kind,
    })
}

/// Parses a full LLM response (NDJSON lines, a JSON array, or a fenced
/// ```json block) into at most `max_items` deduplicated suggestions.
/// Deduplication is case-insensitive on `prompt`.
pub fn parse_suggestions_response(raw: &str, max_items: usize) -> Vec<SuggestedPrompt> {
    let mut results: Vec<SuggestedPrompt> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    let mut push_prompt = |p: SuggestedPrompt, results: &mut Vec<SuggestedPrompt>| {
        let key = p.prompt.to_lowercase();
        if seen.insert(key) {
            results.push(p);
        }
    };

    // Try whole-response JSON array first (covers fenced blocks with a leading
    // fence and trailing prose).
    let stripped = raw.trim();
    let body = stripped
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    if body.starts_with('[') {
        if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(body) {
            for (i, v) in arr.iter().enumerate() {
                if let Ok(line) = serde_json::to_string(v) {
                    if let Some(p) = parse_suggestion_line(&line, i) {
                        push_prompt(p, &mut results);
                    }
                }
                if results.len() >= max_items {
                    break;
                }
            }
            return results;
        }
    }

    // Otherwise treat as NDJSON: one object per line.
    for (i, line) in raw.lines().enumerate() {
        if let Some(p) = parse_suggestion_line(line, i) {
            push_prompt(p, &mut results);
        }
        if results.len() >= max_items {
            break;
        }
    }
    results
}

/// Thread-safe per-tab preemption registry. Each tab holds an `Arc<AtomicBool>`
/// "cancel" flag: when `true`, the background suggestion call should stop.
/// Arming a tab cancels any prior token for that tab and returns a fresh active
/// (false) flag. Cancelling a tab flips its flag to `true` immediately so
/// `submit_turn` preempts any background suggestion call instantly.
#[derive(Default)]
pub struct SuggestionPreemptRegistry {
    tabs: Mutex<HashMap<u32, Arc<AtomicBool>>>,
}

impl SuggestionPreemptRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Cancels any prior token for `tab_id` and returns a fresh active flag.
    pub fn arm_tab(&self, tab_id: u32) -> Arc<AtomicBool> {
        let fresh = Arc::new(AtomicBool::new(false));
        let mut tabs = self.tabs.lock().expect("suggestion registry poisoned");
        if let Some(prev) = tabs.insert(tab_id, fresh.clone()) {
            prev.store(true, Ordering::SeqCst);
        }
        fresh
    }

    /// Immediately sets this tab's flag to `true` so any in-flight background
    /// suggestion call observes cancellation. Other tabs are untouched.
    pub fn cancel_tab(&self, tab_id: u32) {
        let tabs = self.tabs.lock().expect("suggestion registry poisoned");
        if let Some(flag) = tabs.get(&tab_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_ctx() -> SuggestionContext {
        SuggestionContext {
            is_empty_chat: true,
            project_name: Some("Iris".to_string()),
            project_map_summary: None,
            is_mostly_empty_project: true,
            has_arch_docs: false,
            irisweb_notes: vec![],
            last_turn_summary: None,
        }
    }

    #[test]
    fn build_prompt_biases_setup_when_empty_and_no_docs() {
        let prompt = build_suggestion_prompt(&empty_ctx());
        assert!(prompt.contains("setup"), "should mention setup kind");
        assert!(
            prompt.contains("architecture") || prompt.contains("architect"),
            "should include architecture-doc guidance: {prompt}"
        );
        assert!(
            prompt.contains("milestone") || prompt.contains("auditing"),
            "should include audit/first-milestone guidance"
        );
        assert!(prompt.contains("newline-delimited JSON"));
    }

    #[test]
    fn build_prompt_includes_last_turn_and_notes_on_reply_2_plus() {
        let ctx = SuggestionContext {
            is_empty_chat: false,
            project_name: None,
            project_map_summary: Some("src/ has 12 files".to_string()),
            is_mostly_empty_project: false,
            has_arch_docs: true,
            irisweb_notes: vec!["Tauri v2 confirmed".to_string()],
            last_turn_summary: Some("Refactored agent_executor guards".to_string()),
        };
        let prompt = build_suggestion_prompt(&ctx);
        assert!(prompt.contains("Refactored agent_executor guards"));
        assert!(prompt.contains("Tauri v2 confirmed"));
        assert!(prompt.contains("src/ has 12 files"));
        assert!(!prompt.contains("brand-new conversation"));
    }

    #[test]
    fn parse_ndjson_lines() {
        let raw = "{\"label\":\"Setup docs\",\"prompt\":\"Analyze project\",\"kind\":\"setup\"}\n\
                   {\"label\":\"Next step\",\"prompt\":\"Add tests\",\"kind\":\"next_step\"}\n";
        let out = parse_suggestions_response(raw, 3);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].id, "sugg-0");
        assert_eq!(out[0].prompt, "Analyze project");
        assert_eq!(out[1].kind, "next_step");
    }

    #[test]
    fn parse_json_array() {
        let raw = r#"[{"label":"A","prompt":"Do A","kind":"setup"},{"label":"B","prompt":"Do B","kind":"verify"}]"#;
        let out = parse_suggestions_response(raw, 3);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].label, "A");
        assert_eq!(out[1].kind, "verify");
    }

    #[test]
    fn parse_fenced_json_block() {
        let raw = "```json\n[{\"label\":\"A\",\"prompt\":\"Do A\",\"kind\":\"setup\"}]\n```";
        let out = parse_suggestions_response(raw, 3);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].prompt, "Do A");
    }

    #[test]
    fn parse_dedupes_and_caps() {
        let raw = "{\"label\":\"A\",\"prompt\":\"Do A\",\"kind\":\"setup\"}\n\
                   {\"label\":\"A2\",\"prompt\":\"do a\",\"kind\":\"setup\"}\n\
                   {\"label\":\"B\",\"prompt\":\"Do B\",\"kind\":\"next_step\"}\n\
                   {\"label\":\"C\",\"prompt\":\"Do C\",\"kind\":\"verify\"}\n\
                   {\"label\":\"D\",\"prompt\":\"Do D\",\"kind\":\"verify\"}\n";
        let out = parse_suggestions_response(raw, 3);
        assert_eq!(out.len(), 3, "capped at max_items");
        assert_eq!(out[0].prompt, "Do A");
        assert_eq!(out[1].prompt, "Do B");
        assert_eq!(out[2].prompt, "Do C");
    }

    #[test]
    fn parse_drops_blank_and_invalid_lines() {
        let raw = "\nnot json\n{\"label\":\"A\",\"prompt\":\"\",\"kind\":\"setup\"}\n\
                   {\"label\":\"B\",\"prompt\":\"Real\",\"kind\":\"next_step\"}\n";
        let out = parse_suggestions_response(raw, 3);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].prompt, "Real");
    }

    #[test]
    fn preempt_registry_cancel_flips_only_target_tab() {
        let reg = SuggestionPreemptRegistry::new();
        let tab_a = reg.arm_tab(1);
        let tab_b = reg.arm_tab(2);
        assert!(!tab_a.load(Ordering::SeqCst));
        assert!(!tab_b.load(Ordering::SeqCst));

        reg.cancel_tab(1);
        assert!(tab_a.load(Ordering::SeqCst), "cancelled tab flips to true");
        assert!(
            !tab_b.load(Ordering::SeqCst),
            "other tabs unaffected"
        );

        // Arming the same tab again cancels the prior token and returns a fresh flag.
        let tab_a2 = reg.arm_tab(1);
        assert!(tab_a.load(Ordering::SeqCst), "prior token cancelled");
        assert!(!tab_a2.load(Ordering::SeqCst), "fresh flag is active");
    }
}