// Wired into agent_executor.rs in Phase C
#![allow(dead_code)]

//! PC-4: Standalone adversarial vision critique module.
//!
//! Provides:
//! - Detection of visual-capture tools (desktop / scene / editor screenshots).
//! - Recursive extraction of base64 images from MCP tool results.
//! - A strict adversarial QA prompt that forbids rubber-stamping broken scenes.
//! - Robust parsing of the model's audit verdict (JSON or prose fallback).
//! - Formatting of blocking defects for injection into the agent loop.

use serde::{Deserialize, Serialize};

/// Tool names that always count as visual captures.
const VISUAL_TOOL_NAMES: &[&str] = &[
    "capture_desktop_screenshot",
    "get_running_scene_screenshot",
    "get_editor_screenshot",
];

/// Returns `true` when the tool invocation represents a visual capture.
///
/// Matches known built-in screenshot tool names, or any inner MCP tool whose
/// name ends with `_screenshot`.
pub fn is_visual_capture_tool(tool_name: &str, inner_mcp_tool: Option<&str>) -> bool {
    if VISUAL_TOOL_NAMES.contains(&tool_name) {
        return true;
    }
    if let Some(inner) = inner_mcp_tool {
        if inner.ends_with("_screenshot") {
            return true;
        }
    }
    false
}

/// Recursively extracts base64 image payloads from an MCP tool result value.
///
/// Handles:
/// - MCP `content: [{ "type": "image", "data": "..." }]` arrays.
/// - Flat keys `image`, `image_base64`, `base64`.
/// - Inline `data:image/...;base64,...` strings anywhere in the tree.
///
/// Strips any `data:image/...;base64,` prefix, deduplicates, and caps at 2 images.
pub fn extract_base64_images_from_tool_result(value: &serde_json::Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    extract_images_recursive(value, &mut out);
    // Deduplicate while preserving order.
    let mut seen = std::collections::HashSet::new();
    out.retain(|s| seen.insert(s.clone()));
    out.truncate(2);
    out
}

fn extract_images_recursive(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                extract_images_recursive(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            // MCP content items: { "type": "image", "data": "<base64>" }
            if map.get("type").and_then(|v| v.as_str()) == Some("image") {
                if let Some(data) = map.get("data").and_then(|v| v.as_str()) {
                    push_image(out, data);
                }
            }
            // Flat image keys.
            for key in ["image", "image_base64", "base64"] {
                if let Some(v) = map.get(key).and_then(|v| v.as_str()) {
                    push_image(out, v);
                }
            }
            // Recurse into all values.
            for v in map.values() {
                extract_images_recursive(v, out);
            }
        }
        serde_json::Value::String(s) => {
            // Inline data-URI strings.
            if let Some(rest) = s.strip_prefix("data:image/") {
                if let Some(idx) = rest.find(";base64,") {
                    let payload = &rest[idx + ";base64,".len()..];
                    if !payload.is_empty() {
                        out.push(payload.to_string());
                    }
                }
            }
        }
        _ => {}
    }
}

fn push_image(out: &mut Vec<String>, raw: &str) {
    let cleaned = strip_data_uri_prefix(raw);
    if !cleaned.is_empty() {
        out.push(cleaned.to_string());
    }
}

fn strip_data_uri_prefix(s: &str) -> &str {
    if let Some(rest) = s.strip_prefix("data:image/") {
        if let Some(idx) = rest.find(";base64,") {
            return &rest[idx + ";base64,".len()..];
        }
    }
    s
}

/// Builds the strict adversarial visual-QA prompt.
///
/// The model must reply with JSON:
/// `{"verdict":"pass"|"defects","summary":"...","defects":["..."]}`
/// and is explicitly forbidden from approving blank/all-black scenes,
/// overlapping walls/sprites/UI, clipped text, off-screen objects, objects
/// pinned flush against walls/borders, HUD text mismatches, and wrong
/// object/collectible counts.
pub fn build_adversarial_critique_prompt(task_goal: &str, source_tool: &str) -> String {
    format!(
        "You are an adversarial visual QA reviewer. A screenshot was captured via `{source_tool}`.\n\
         Task goal: {task_goal}\n\n\
         Inspect the image ruthlessly. You MUST NOT approve any image that shows:\n\
         - A blank, black, or empty frame (nothing rendered, e.g. \"all black\" or an \"empty screenshot\").\n\
         - Overlapping walls, sprites, or UI elements.\n\
         - Clipped or cut-off text, or unreadable HUD text.\n\
         - Objects rendered off-screen or outside the visible viewport.\n\
         - Objects pinned flush against walls or borders (e.g. stuck against a wall, pinned to the border, clipped by a wall).\n\n\
         Additionally verify, pixel by pixel:\n\
         - HUD text: quote the exact HUD text verbatim as rendered; flag any mismatch with the task goal.\n\
         - Counts: count the exact number of key objects/collectibles visible and compare with the task goal.\n\
         - Pixel grounding: describe ONLY pixels visible in the image. Never infer or assume features that are not shown.\n\n\
         Respond ONLY with a JSON object in exactly this shape:\n\
         {{\"verdict\":\"pass\"|\"defects\",\"summary\":\"...\",\"defects\":[\"...\"]}}\n\n\
         Use \"pass\" only if the image fully satisfies the task goal with zero visual defects.\n\
         Otherwise use \"defects\" and list every concrete defect you can see in \"defects\".\n\
         Do not include any text outside the JSON object."
    )
}

/// Parsed visual audit verdict.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct VisualAuditReport {
    pub passed: bool,
    pub summary: String,
    pub defects: Vec<String>,
}

/// Parses the model's raw critique response into a [`VisualAuditReport`].
///
/// Handles plain JSON and fenced ```json blocks. On parse failure or an
/// unparseable verdict, falls back to prose analysis: the report is marked
/// `passed = false` when defect-like words appear in the prose.
pub fn parse_visual_audit_report(raw: &str) -> VisualAuditReport {
    let candidate = extract_json_candidate(raw);
    if let Some(json_str) = candidate {
        if let Ok(parsed) = serde_json::from_str::<AuditJson>(&json_str) {
            let verdict = parsed.verdict.trim().to_lowercase();
            let defects = parsed.defects.unwrap_or_default();
            let passed = verdict == "pass" && defects.is_empty();
            return VisualAuditReport {
                passed,
                summary: parsed.summary.unwrap_or_default(),
                defects,
            };
        }
    }
    // Prose fallback: safe phrase matching only (bare keywords like "wall",
    // "border" or "empty" would false-positive on clean-scene descriptions
    // such as "border looks clean").
    let lower = raw.to_lowercase();
    let defect_words = [
        "overlap",
        "misaligned",
        "blank",
        "missing",
        "clipped",
        "broken",
        "off-screen",
        // Pinning / flush-against-wall phrases.
        "stuck against",
        "pinned to",
        "flush against",
        // Empty / unreadable frames.
        "all black",
        "empty screenshot",
        "unreadable",
    ];
    let found: Vec<String> = defect_words
        .iter()
        .filter(|w| lower.contains(**w))
        .map(|w| w.to_string())
        .collect();
    let passed = found.is_empty();
    VisualAuditReport {
        passed,
        summary: raw.trim().to_string(),
        defects: found,
    }
}

#[derive(Deserialize)]
struct AuditJson {
    verdict: String,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    defects: Option<Vec<String>>,
}

/// Extracts a JSON object candidate from raw text: first tries a fenced
/// ```json block, then the first `{...}` span.
fn extract_json_candidate(raw: &str) -> Option<String> {
    // Fenced block.
    if let Some(start) = raw.find("```json") {
        let after = &raw[start + "```json".len()..];
        if let Some(end) = after.find("```") {
            let block = after[..end].trim();
            if block.starts_with('{') {
                return Some(block.to_string());
            }
        }
    }
    // Bare object span: from first '{' to last '}'.
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    if end > start {
        Some(raw[start..=end].to_string())
    } else {
        None
    }
}

/// Formats the critique result for injection into the agent loop.
///
/// Blocking defects are listed cleanly; a pass yields a short confirmation.
pub fn format_critique_for_agent(source_tool: &str, report: &VisualAuditReport) -> String {
    if report.passed {
        return format!(
            "[Vision QA via {source_tool}] PASS: {}",
            report.summary.trim()
        );
    }
    let mut out = format!(
        "[Vision QA via {source_tool}] BLOCKED — {} defect(s) found:\n",
        report.defects.len()
    );
    for (i, defect) in report.defects.iter().enumerate() {
        out.push_str(&format!("  {}. {}\n", i + 1, defect.trim()));
    }
    if !report.summary.trim().is_empty() {
        out.push_str(&format!("Summary: {}\n", report.summary.trim()));
    }
    out.push_str("Fix the listed defects before proceeding.");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn visual_tool_detection_positive_and_negative() {
        assert!(is_visual_capture_tool("capture_desktop_screenshot", None));
        assert!(is_visual_capture_tool("get_running_scene_screenshot", None));
        assert!(is_visual_capture_tool("get_editor_screenshot", None));
        assert!(is_visual_capture_tool("some_tool", Some("godot_take_screenshot")));
        assert!(is_visual_capture_tool("x", Some("any_screenshot")));
        assert!(!is_visual_capture_tool("read_file", None));
        assert!(!is_visual_capture_tool("run_command", Some("shell_exec")));
        assert!(!is_visual_capture_tool("screenshot", Some("capture")));
    }

    #[test]
    fn extract_images_mcp_content_array() {
        let value = json!({
            "content": [
                {"type": "text", "text": "here you go"},
                {"type": "image", "data": "QUJD"},
                {"type": "image", "data": "data:image/png;base64,REVG"}
            ]
        });
        let images = extract_base64_images_from_tool_result(&value);
        assert_eq!(images, vec!["QUJD".to_string(), "REVG".to_string()]);
    }

    #[test]
    fn extract_images_flat_and_data_uri_and_caps() {
        let value = json!({
            "image_base64": "AAA=",
            "nested": {"image": "data:image/jpeg;base64,BBB="},
            "extra": "CCC=",
            "more": "DDD="
        });
        let images = extract_base64_images_from_tool_result(&value);
        assert_eq!(images.len(), 2, "must cap at 2 images");
        assert_eq!(images[0], "AAA=");
        assert_eq!(images[1], "BBB=");
    }

    #[test]
    fn extract_images_deduplicates() {
        let value = json!({
            "content": [
                {"type": "image", "data": "SAME"},
                {"type": "image", "data": "SAME"}
            ]
        });
        let images = extract_base64_images_from_tool_result(&value);
        assert_eq!(images, vec!["SAME".to_string()]);
    }

    #[test]
    fn parse_clean_json_pass() {
        let raw = r#"{"verdict":"pass","summary":"Scene looks correct","defects":[]}"#;
        let report = parse_visual_audit_report(raw);
        assert!(report.passed);
        assert_eq!(report.summary, "Scene looks correct");
        assert!(report.defects.is_empty());
    }

    #[test]
    fn parse_fenced_json_defects() {
        let raw = "Here is my review:\n```json\n{\"verdict\":\"defects\",\"summary\":\"UI issues\",\"defects\":[\"Text is clipped at the right edge\",\"HUD overlaps the minimap\"]}\n```";
        let report = parse_visual_audit_report(raw);
        assert!(!report.passed);
        assert_eq!(report.defects.len(), 2);
        assert_eq!(report.summary, "UI issues");
    }

    #[test]
    fn parse_prose_fallback_catches_overlap() {
        let raw = "The left wall overlaps the pink bumper and the sprite looks broken.";
        let report = parse_visual_audit_report(raw);
        assert!(!report.passed, "prose defect words must force passed=false");
        assert!(report.defects.contains(&"overlap".to_string()));
        assert!(report.defects.contains(&"broken".to_string()));
    }

    #[test]
    fn format_critique_blocks_with_defects() {
        let report = VisualAuditReport {
            passed: false,
            summary: "Layout issues".into(),
            defects: vec!["Wall overlaps bumper".into(), "Text clipped".into()],
        };
        let out = format_critique_for_agent("get_running_scene_screenshot", &report);
        assert!(out.contains("BLOCKED"));
        assert!(out.contains("1. Wall overlaps bumper"));
        assert!(out.contains("2. Text clipped"));
    }

    #[test]
    fn format_critique_pass_message() {
        let report = VisualAuditReport {
            passed: true,
            summary: "All clear".into(),
            defects: vec![],
        };
        let out = format_critique_for_agent("capture_desktop_screenshot", &report);
        assert!(out.contains("PASS"));
        assert!(out.contains("All clear"));
    }

    #[test]
    fn adversarial_prompt_forbids_rubber_stamping() {
        let prompt = build_adversarial_critique_prompt("verify menu renders", "get_editor_screenshot");
        assert!(prompt.contains("get_editor_screenshot"));
        assert!(prompt.contains("verify menu renders"));
        assert!(prompt.contains("blank"));
        assert!(prompt.contains("all black"));
        assert!(prompt.contains("Overlapping"));
        assert!(prompt.contains("Clipped"));
        assert!(prompt.contains("off-screen"));
        assert!(prompt.contains("\"verdict\":\"pass\"|\"defects\""));
    }

    #[test]
    fn adversarial_prompt_requires_pixel_grounding_and_pin_checks() {
        let prompt = build_adversarial_critique_prompt("collect 3 diamonds", "capture_desktop_screenshot");
        // Wall/border pinning checks.
        assert!(prompt.contains("pinned flush against walls or borders"));
        assert!(prompt.contains("stuck against"));
        assert!(prompt.contains("pinned to the border"));
        // Exact counts of key objects/collectibles.
        assert!(prompt.contains("exact number of key objects/collectibles"));
        // Verbatim HUD text.
        assert!(prompt.contains("verbatim"));
        // Pixel grounding: only describe visible pixels.
        assert!(prompt.contains("ONLY pixels visible in the image"));
        assert!(prompt.contains("Never infer"));
    }

    #[test]
    fn prose_fallback_flags_pinning_but_not_clean_border() {
        let bad = parse_visual_audit_report(
            "The red diamond is stuck against the right border of the viewport.",
        );
        assert!(!bad.passed, "pinning phrase must force passed=false");
        assert!(bad.defects.contains(&"stuck against".to_string()));

        let good = parse_visual_audit_report(
            "The border looks clean and the gray frame is fully visible.",
        );
        assert!(good.passed, "clean-scene prose must pass");
    }
}