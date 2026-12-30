#![allow(dead_code)]
// PC-13 (pc/phase-c-prep): Standalone peer snapshot sanitizer & formatter for the
// Phase E peer mesh. Self-contained by design: no `crate::peer_mesh` dependency.
// Wired into controller_server.rs in Phase E.

use serde::{Deserialize, Serialize};

/// Raw, unsanitized execution state reported by a local Iris instance.
/// Produced by the executor loop; consumed by `build_sanitized_peer_snapshot`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawSnapshotInput {
    /// Stable identifier of the Iris tab/machine emitting this snapshot.
    pub tab_id: String,
    /// When true, sensitive fields (objective, reasoning, git branch) are redacted.
    pub is_private: bool,
    pub task_id: String,
    pub objective: String,
    pub step_index: usize,
    pub total_steps: usize,
    pub current_tool: String,
    pub elapsed_secs: u64,
    /// Set when the executor detects it is making no forward progress.
    pub stuck_signal: bool,
    /// Full reasoning log, oldest line first.
    pub reasoning_lines: Vec<String>,
    pub git_branch: String,
    pub touched_paths: Vec<String>,
}

/// Sanitized snapshot safe to broadcast to peer machines over the mesh.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerSnapshot {
    pub tab_id: String,
    pub task_id: String,
    pub objective: String,
    pub step_index: usize,
    pub total_steps: usize,
    pub current_tool: String,
    pub elapsed_secs: u64,
    pub stuck_signal: bool,
    /// Newest-first tail of the reasoning log, each line truncated to
    /// `max_chars_per_line` on a UTF-8 char boundary.
    pub reasoning_tail: Vec<String>,
    pub git_branch: String,
    pub touched_paths: Vec<String>,
    /// True when privacy redaction has been applied.
    pub redacted: bool,
}

/// Marker written in place of redacted free-text fields.
const REDACTED_PLACEHOLDER: &str = "[redacted]";

/// Redact a snapshot when `is_private` is true: sets `redacted = true` and
/// strips `objective`, `reasoning_tail`, and `git_branch`.
pub fn redact_snapshot_if_private(mut snap: PeerSnapshot, is_private: bool) -> PeerSnapshot {
    if !is_private {
        return snap;
    }
    snap.objective = REDACTED_PLACEHOLDER.to_string();
    snap.reasoning_tail = Vec::new();
    snap.git_branch = String::new();
    snap.redacted = true;
    snap
}

/// Truncate `line` to at most `max_chars_per_line` characters, cutting only
/// at UTF-8 char boundaries (never mid-codepoint).
fn truncate_on_char_boundary(line: &str, max_chars_per_line: usize) -> String {
    if line.chars().count() <= max_chars_per_line {
        return line.to_string();
    }
    // Walk char by char, accumulating byte offset until we hit the limit.
    let mut byte_offset = 0;
    let mut taken = 0;
    for (idx, ch) in line.char_indices() {
        if taken >= max_chars_per_line {
            return line[..byte_offset].to_string();
        }
        byte_offset = idx + ch.len_utf8();
        taken += 1;
    }
    line.to_string()
}

/// Build a sanitized, peer-safe snapshot from raw executor state.
///
/// - Keeps only the newest `max_reasoning_lines` lines (newest first).
/// - Truncates each line to `max_chars_per_line` chars on a UTF-8 boundary.
/// - Applies privacy redaction when `input.is_private` is true.
pub fn build_sanitized_peer_snapshot(
    input: &RawSnapshotInput,
    max_reasoning_lines: usize,
    max_chars_per_line: usize,
) -> PeerSnapshot {
    // Newest lines first, capped to the tail window.
    let mut tail: Vec<String> = input
        .reasoning_lines
        .iter()
        .rev()
        .take(max_reasoning_lines)
        .map(|line| truncate_on_char_boundary(line, max_chars_per_line))
        .collect();
    // Present oldest-first for readability.
    tail.reverse();

    let snap = PeerSnapshot {
        tab_id: input.tab_id.clone(),
        task_id: input.task_id.clone(),
        objective: input.objective.clone(),
        step_index: input.step_index,
        total_steps: input.total_steps,
        current_tool: input.current_tool.clone(),
        elapsed_secs: input.elapsed_secs,
        stuck_signal: input.stuck_signal,
        reasoning_tail: tail,
        git_branch: input.git_branch.clone(),
        touched_paths: input.touched_paths.clone(),
        redacted: false,
    };
    redact_snapshot_if_private(snap, input.is_private)
}

/// Format a snapshot as a concise multi-line status block for peer display.
pub fn format_snapshot_compact_summary(snapshot: &PeerSnapshot) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "[{}] task={} step {}/{} tool={} elapsed={}s{}\n",
        snapshot.tab_id,
        snapshot.task_id,
        snapshot.step_index,
        snapshot.total_steps,
        snapshot.current_tool,
        snapshot.elapsed_secs,
        if snapshot.stuck_signal { " [STUCK]" } else { "" },
    ));
    if snapshot.redacted {
        out.push_str("objective: [redacted]\n");
        out.push_str("reasoning: [redacted]\n");
        out.push_str("branch: [redacted]\n");
    } else {
        out.push_str(&format!("objective: {}\n", snapshot.objective));
        if snapshot.reasoning_tail.is_empty() {
            out.push_str("reasoning: (none)\n");
        } else {
            out.push_str("reasoning:\n");
            for line in &snapshot.reasoning_tail {
                out.push_str(&format!("  | {}\n", line));
            }
        }
        out.push_str(&format!("branch: {}\n", snapshot.git_branch));
    }
    if !snapshot.touched_paths.is_empty() {
        out.push_str(&format!(
            "paths: {}\n",
            snapshot.touched_paths.join(", ")
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_input(is_private: bool) -> RawSnapshotInput {
        RawSnapshotInput {
            tab_id: "tab-alpha".to_string(),
            is_private,
            task_id: "task-42".to_string(),
            objective: "Refactor the auth module".to_string(),
            step_index: 3,
            total_steps: 7,
            current_tool: "run_command".to_string(),
            elapsed_secs: 125,
            stuck_signal: false,
            reasoning_lines: vec![
                "first".to_string(),
                "second".to_string(),
                "third".to_string(),
                "fourth".to_string(),
                "fifth".to_string(),
            ],
            git_branch: "feat/auth-refactor".to_string(),
            touched_paths: vec![
                "src/auth/mod.rs".to_string(),
                "src/auth/token.rs".to_string(),
            ],
        }
    }

    #[test]
    fn non_private_keeps_fields_and_newest_tail() {
        let snap = build_sanitized_peer_snapshot(&sample_input(false), 2, 100);
        assert_eq!(snap.objective, "Refactor the auth module");
        assert_eq!(snap.step_index, 3);
        assert_eq!(snap.total_steps, 7);
        assert_eq!(snap.git_branch, "feat/auth-refactor");
        assert!(!snap.redacted);
        // Tail keeps only the newest 2 lines, oldest-first.
        assert_eq!(snap.reasoning_tail, vec!["fourth", "fifth"]);
    }

    #[test]
    fn tail_truncation_is_utf8_char_boundary_safe() {
        // 5 chars, each multi-byte; limit of 3 chars must cut cleanly.
        let mut input = sample_input(false);
        input.reasoning_lines = vec!["héllo wörld".to_string()];
        let snap = build_sanitized_peer_snapshot(&input, 5, 3);
        assert_eq!(snap.reasoning_tail, vec!["hél"]);
        // Limit larger than the line leaves it untouched.
        let snap2 = build_sanitized_peer_snapshot(&input, 5, 50);
        assert_eq!(snap2.reasoning_tail, vec!["héllo wörld"]);
    }

    #[test]
    fn private_snapshot_is_redacted() {
        let snap = build_sanitized_peer_snapshot(&sample_input(true), 10, 200);
        assert!(snap.redacted);
        assert_eq!(snap.objective, REDACTED_PLACEHOLDER);
        assert!(snap.reasoning_tail.is_empty());
        assert!(snap.git_branch.is_empty());
        // Non-sensitive fields survive.
        assert_eq!(snap.tab_id, "tab-alpha");
        assert_eq!(snap.task_id, "task-42");
        assert_eq!(snap.current_tool, "run_command");
    }

    #[test]
    fn redact_helper_is_noop_when_not_private() {
        let snap = build_sanitized_peer_snapshot(&sample_input(false), 10, 200);
        let unchanged = redact_snapshot_if_private(snap.clone(), false);
        assert_eq!(unchanged, snap);
        let redacted = redact_snapshot_if_private(snap, true);
        assert!(redacted.redacted);
    }

    #[test]
    fn compact_summary_active_snapshot() {
        let snap = build_sanitized_peer_snapshot(&sample_input(false), 10, 200);
        let summary = format_snapshot_compact_summary(&snap);
        assert!(summary.contains("[tab-alpha]"));
        assert!(summary.contains("task=task-42"));
        assert!(summary.contains("step 3/7"));
        assert!(summary.contains("tool=run_command"));
        assert!(summary.contains("elapsed=125s"));
        assert!(summary.contains("objective: Refactor the auth module"));
        assert!(summary.contains("branch: feat/auth-refactor"));
        assert!(summary.contains("| fifth"));
        assert!(summary.contains("src/auth/mod.rs"));
        assert!(!summary.contains("[STUCK]"));
    }

    #[test]
    fn compact_summary_redacted_snapshot() {
        let snap = build_sanitized_peer_snapshot(&sample_input(true), 10, 200);
        let summary = format_snapshot_compact_summary(&snap);
        assert!(summary.contains("[tab-alpha]"));
        assert!(summary.contains("objective: [redacted]"));
        assert!(summary.contains("reasoning: [redacted]"));
        assert!(summary.contains("branch: [redacted]"));
        assert!(!summary.contains("Refactor the auth module"));
        assert!(!summary.contains("feat/auth-refactor"));
    }
}