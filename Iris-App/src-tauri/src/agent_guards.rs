//! Deterministic loop, alternating-cycle, and stagnant-diff breakers for the Iris agent loop.
//! Pure state machine with zero LLM calls: inspects normalized tool-call records and decides
//! whether to allow, warn-and-redirect, or trip a breaker.

use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

/// Sprint 4C-5: Classify whether a tool call mutates state, based ONLY on the tool name
/// and its arguments. Pure function with zero app/Godot-specific logic.
///
/// - `project_files`: mutating only for write/replace/apply_diff/delete/move/mkdir/create;
///   read/list/search (and any other read-only action) are NOT mutations.
/// - `call_project_tool`: NOT a mutation when `effect == "read"`; a mutation when
///   `effect == "write"` or any other mutating effect.
/// - `git_worktree_sandbox`: mutating only for create/cleanup; inspect_diff/run_gates are
///   read/verify-only.
/// - `ssh_action` / `desktop_action` / `clone_repository`: always mutating.
/// - All other tools: not a mutation.
pub fn is_mutation_tool_call(tool: &str, args: &Value) -> bool {
    match tool {
        "write_file" | "edit_file" => true,
        "read_file" | "search_files" | "list_files" => false,
        "project_files" => matches!(
            args.get("action").and_then(Value::as_str),
            Some("write" | "append" | "replace" | "apply_diff" | "delete" | "move" | "mkdir" | "create")
        ),
        "call_project_tool" => {
            match args.get("effect").and_then(Value::as_str) {
                // Explicit read-only MCP calls are never mutations.
                Some("read") => false,
                // Missing effect defaults to mutating (conservative: write-side effects).
                _ => true,
            }
        }
        "git_worktree_sandbox" => matches!(
            args.get("action").and_then(Value::as_str),
            Some("create" | "cleanup")
        ),
        "ssh_action" | "desktop_action" | "clone_repository" => true,
        _ => false,
    }
}
/// PC-W1E: strip repeated leading shell boilerplate segments so trace labels show the real
/// command. Handles macOS/zsh chains (`export PATH=... &&`, `cd <dir> &&`) and Windows
/// PowerShell 5.1 chains (`Set-Location <dir>;`). Leading/trailing whitespace is trimmed.
#[allow(dead_code)]
pub fn strip_shell_boilerplate_prefix(cmd: &str) -> &str {
    let mut rest = cmd.trim();
    loop {
        let trimmed = rest.trim_start();
        // PowerShell: "Set-Location <dir>;" (case-insensitive command name).
        if trimmed.len() >= 12 && trimmed[..12].eq_ignore_ascii_case("set-location") {
            if let Some(idx) = trimmed.find(';') {
                rest = &trimmed[idx + 1..];
                continue;
            }
        }
        // zsh/bash chains: "<segment> &&" or "<segment> ||".
        if let Some(idx) = find_chain_separator(trimmed) {
            let segment = trimmed[..idx].trim();
            let lower = segment.to_lowercase();
            let is_boilerplate = lower.starts_with("export ")
                || lower.starts_with("cd ")
                || lower == "cd"
                || lower.starts_with("set-location ");
            if is_boilerplate {
                rest = &trimmed[idx + 2..];
                continue;
            }
        }
        break;
    }
    rest.trim()
}

/// Find the byte index of the first unquoted `&&` or `||` separator.
fn find_chain_separator(cmd: &str) -> Option<usize> {
    let bytes = cmd.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut idx = 0;
    while idx < bytes.len() {
        let b = bytes[idx];
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'"' && !in_single {
            in_double = !in_double;
        } else if !in_single && !in_double && idx + 1 < bytes.len() {
            if (b == b'&' && bytes[idx + 1] == b'&') || (b == b'|' && bytes[idx + 1] == b'|') {
                return Some(idx);
            }
        }
        idx += 1;
    }
    None
}

/// PC-W1E: true when the command is a clearly read-only inspection probe (grep, rg,
/// sed -n, head, tail, wc, cat, ls, find, git status/diff/log, Select-String,
/// Get-Content, Test-Path, Get-ChildItem) and NOT a mutating/verify/build command
/// (cargo, npm, node, git add/commit/push/checkout/merge, rm, mv, cp, python,
/// sed -i, or any unquoted output redirect `>` / `>>` / Set-Content / Out-File).
#[allow(dead_code)]
pub fn is_readonly_shell_command(cmd: &str) -> bool {
    let cmd = strip_shell_boilerplate_prefix(cmd);
    if cmd.is_empty() {
        return false;
    }
    // Any unquoted output redirect disqualifies read-only.
    if has_unquoted_redirect(cmd) {
        return false;
    }
    let lower = cmd.to_lowercase();
    for write_cmd in ["set-content", "out-file", "add-content", "new-item", "remove-item", "copy-item", "move-item"] {
        if lower.starts_with(write_cmd) {
            return false;
        }
    }
    // Split into segments on ';' (PowerShell) and '&&'/'||' (zsh/bash); every segment
    // must be a recognized read-only probe.
    let segments = split_segments(cmd);
    if segments.is_empty() {
        return false;
    }
    segments.iter().all(|segment| segment_is_readonly(segment.trim()))
}

/// Split a command into segments on unquoted ';' / '&&' / '||' separators.
fn split_segments(cmd: &str) -> Vec<&str> {
    let mut segments = Vec::new();
    let mut start = 0;
    let bytes = cmd.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut idx = 0;
    while idx < bytes.len() {
        let b = bytes[idx];
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'"' && !in_single {
            in_double = !in_double;
        } else if !in_single && !in_double {
            if b == b';' {
                segments.push(&cmd[start..idx]);
                start = idx + 1;
            } else if idx + 1 < bytes.len() && ((b == b'&' && bytes[idx + 1] == b'&') || (b == b'|' && bytes[idx + 1] == b'|')) {
                segments.push(&cmd[start..idx]);
                start = idx + 2;
                idx += 1;
            }
        }
        idx += 1;
    }
    segments.push(&cmd[start..]);
    segments.retain(|segment| !segment.trim().is_empty());
    segments
}

/// True when the command contains an unquoted `>` redirect character.
fn has_unquoted_redirect(cmd: &str) -> bool {
    let bytes = cmd.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut idx = 0;
    while idx < bytes.len() {
        let b = bytes[idx];
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'"' && !in_single {
            in_double = !in_double;
        } else if b == b'>' && !in_single && !in_double {
            return true;
        }
        idx += 1;
    }
    false
}

/// Classify a single command segment (no separators) as a read-only inspection probe.
fn segment_is_readonly(segment: &str) -> bool {
    if segment.is_empty() {
        return false;
    }
    let mut parts = segment.split_whitespace();
    let first = parts.next().unwrap_or("");
    let first_lower = first.to_lowercase();
    match first_lower.as_str() {
        "grep" | "rg" | "head" | "tail" | "wc" | "cat" | "ls" | "find" | "select-string" | "get-content" | "test-path" | "get-childitem" | "dir" | "echo" | "write-output" => true,
        "sed" => {
            // `sed -n` is read-only; `sed -i` (in-place edit) is mutating.
            let mut sed_iter = parts.clone();
            while let Some(flag) = sed_iter.next() {
                if flag.starts_with('-') {
                    if flag.contains('i') {
                        return false;
                    }
                    if flag.contains('n') {
                        return true;
                    }
                } else {
                    break;
                }
            }
            false
        }
        "git" => {
            let sub = parts.next().unwrap_or("").to_lowercase();
            matches!(sub.as_str(), "status" | "diff" | "log" | "show" | "branch")
        }
        _ => false,
    }
}

/// Verdict returned by [`AgentLoopGuard::evaluate`] after inspecting a tool-call record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GuardVerdict {
    /// The call is allowed to proceed.
    Allow,
    /// The call is allowed, but a concise corrective hint should be injected into the next
    /// observation/context so the model pivots away from the repeating pattern.
    WarnAndRedirect(String),
    /// The breaker has tripped; the loop should halt cleanly with a structured pause/recovery
    /// outcome and a clear user-facing explanation.
    TripBreaker(String),
}

/// A normalized record of a single tool call, used by [`AgentLoopGuard`] to detect loops.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolCallRecord {
    /// Normalized tool name (e.g. `"project_files"`).
    pub tool: String,
    /// Canonical, stable fingerprint of the arguments (stable JSON serialization / hash).
    pub args_fingerprint: String,
    /// Optional target path (e.g. file path for `project_files`).
    pub target_path: Option<String>,
    /// True when this call mutates state (write/replace/move/delete/exec/etc.).
    pub is_mutation: bool,
    /// True when the tool call succeeded.
    pub succeeded: bool,
    /// Optional diff signature for mutations (e.g. hash of old_text/new_text).
    pub diff_signature: Option<String>,
    /// Sprint 4C-5: True when this record reflects an ACTUAL executed outcome.
    /// Pre-execution records leave this false so the stagnation breaker never
    /// counts a mutation that has not run yet (false-positive trip fix).
    pub outcome_known: bool,
}

impl ToolCallRecord {
    /// Build a pre-execution record (outcome not yet known).
    pub fn pre_execution(tool: &str, args_fingerprint: &str, target_path: Option<&str>, is_mutation: bool) -> Self {
        Self {
            tool: tool.to_string(),
            args_fingerprint: args_fingerprint.to_string(),
            target_path: target_path.map(String::from),
            is_mutation,
            succeeded: false,
            diff_signature: None,
            outcome_known: false,
        }
    }

    /// Build a post-execution record with the real outcome recorded.
    #[allow(dead_code)]
    pub fn post_execution(tool: &str, args_fingerprint: &str, target_path: Option<&str>, is_mutation: bool, succeeded: bool) -> Self {
        Self {
            tool: tool.to_string(),
            args_fingerprint: args_fingerprint.to_string(),
            target_path: target_path.map(String::from),
            is_mutation,
            succeeded,
            diff_signature: None,
            outcome_known: true,
        }
    }
}

// ============================================================================
// Step 4.1a: Canonicalized 4D Loop Guard
// ============================================================================

/// Stable class of a tool call for 4D fingerprinting. Tools that share a class are
/// considered "same tool class" for Jaccard similarity and zero-progress escalation.
// Step 4.1a: these APIs are consumed by the executor wiring in 4.1b.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ToolClass {
    /// `project_files` read/list/search-style actions.
    ProjectRead,
    /// `project_files` write/replace/apply_diff/delete/move/mkdir/create actions.
    ProjectWrite,
    /// `call_project_tool` with `effect == "read"`.
    McpRead,
    /// `call_project_tool` with any other (mutating) effect.
    McpWrite,
    /// `git_worktree_sandbox` create/cleanup.
    SandboxMutate,
    /// `git_worktree_sandbox` inspect_diff/run_gates and similar verify actions.
    SandboxVerify,
    /// Always-mutating tools: `ssh_action`, `desktop_action`, `clone_repository`.
    RemoteAction,
    /// Everything else (web search, telemetry, chat-only helpers, ...).
    Other,
}

impl ToolClass {
    /// Classify a tool call into its stable class from tool name + arguments.
    pub fn classify(tool: &str, args: &Value) -> Self {
        match tool {
            "read_file" | "search_files" | "list_files" => ToolClass::ProjectRead,
            "write_file" | "edit_file" => ToolClass::ProjectWrite,
            "project_files" => match args.get("action").and_then(Value::as_str) {
                Some("write" | "replace" | "apply_diff" | "delete" | "move" | "mkdir" | "create") => {
                    ToolClass::ProjectWrite
                }
                _ => ToolClass::ProjectRead,
            },
            "call_project_tool" => match args.get("effect").and_then(Value::as_str) {
                Some("read") => ToolClass::McpRead,
                _ => ToolClass::McpWrite,
            },
            "git_worktree_sandbox" => match args.get("action").and_then(Value::as_str) {
                Some("create" | "cleanup") => ToolClass::SandboxMutate,
                _ => ToolClass::SandboxVerify,
            },
            "ssh_action" | "desktop_action" | "clone_repository" => ToolClass::RemoteAction,
            _ => ToolClass::Other,
        }
    }
}

/// Step 4.2b: Canonicalize tool arguments into a stable, loop-detection-friendly form.
///
/// Strips noise that makes two *semantically identical* calls look different:
/// - all whitespace (runs collapsed to single spaces, trimmed),
/// - trailing `echo` markers/counters such as `END7`, `END8`, `[END 12]`,
/// - small numeric slice limits: `-n 15`/`-n 12` and `cut -c1-50`/`cut -c1-45`
///   are normalized to `-n <N>` / `cut -c1-<N>` (the limit is loop noise, not intent),
/// - JSON argument key order (object keys are sorted recursively).
///
/// Step 4.2b: For `project_files`, the semantic slice coordinates (`action`, `path`,
/// `start_line`, `end_line`) are PRESERVED verbatim so reading different slices of the
/// same file never collides into a false 4D repeat. Only pure noise keys (e.g. loop
/// counters, echo markers) are stripped from the canonical form.
///
/// Pure function: identical canonical output => the calls are treated as repeats.
#[allow(dead_code)]
pub fn canonicalize_tool_args(tool: &str, args: &Value) -> String {
    // Step 4.2c-1: project_files reads with distinct line ranges must not collide.
    if matches!(tool, "project_files" | "read_file" | "search_files" | "list_files" | "write_file" | "edit_file") {
        if let Value::Object(map) = args {
            let mut semantic = serde_json::Map::new();
            // Preserve all semantic slice coordinates verbatim.
            for key in ["action", "path", "file_path", "filepath", "file", "repo_id", "start_line", "end_line", "query", "pattern", "text", "term", "regex", "extension", "page", "offset", "limit", "destination"] {
                if let Some(value) = map.get(key) {
                    semantic.insert(key.to_string(), value.clone());
                }
            }
            // For large mutation payloads, insert stable_hash instead of bloating canonical string.
            for key in ["content", "old_text", "new_text"] {
                if let Some(value) = map.get(key) {
                    if let Value::String(s) = value {
                        let hash = format!("{:016x}", stable_hash(s));
                        semantic.insert(format!("{}_hash", key), json!(hash));
                    }
                }
            }
            // If we captured at least the action+path, use the semantic subset;
            // otherwise fall through to full canonicalization.
            if tool != "project_files" || (semantic.contains_key("action") && semantic.contains_key("path")) {
                let raw = serde_json::Value::Object(semantic).to_string();
                return canonicalize_text(&raw);
            }
        }
    }
    let _ = tool; // Tool name is not part of the argument payload; kept for API symmetry.
    let raw = match args {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    canonicalize_text(&raw)
}

/// Canonicalize an arbitrary text blob (command strings, observations, error messages).
#[allow(dead_code)]
pub fn canonicalize_text(input: &str) -> String {
    // 1. Collapse whitespace runs to a single space and trim.
    let mut collapsed = String::with_capacity(input.len());
    let mut in_space = false;
    for c in input.chars() {
        if c.is_whitespace() {
            in_space = true;
        } else {
            if in_space && !collapsed.is_empty() {
                collapsed.push(' ');
            }
            in_space = false;
            collapsed.push(c);
        }
    }

    // 2. Strip trailing echo markers/counters (END7, END8, [END 12], ...), repeatedly.
    let mut text = collapsed;
    loop {
        let trimmed = text.trim_end();
        let candidate = strip_trailing_end_marker(trimmed);
        if candidate.len() == trimmed.len() {
            break;
        }
        text = candidate.to_string();
    }

    // 3. Normalize small numeric slice limits: `-n 15` -> `-n <N>`, `cut -c1-50` -> `cut -c1-<N>`.
    normalize_slice_limits(text.trim_end())
}

/// Strip a single trailing `END<digits>` / `[END <digits>]` marker if present.
fn strip_trailing_end_marker(text: &str) -> String {
    // Tolerate an optional closing bracket after the marker, e.g. "[END 12]".
    if text.ends_with(']') {
        if let Some(bracket_open) = text.rfind('[') {
            let inner = &text[bracket_open + 1..text.len() - 1];
            let upper = inner.to_uppercase();
            if let Some(rest) = upper.strip_prefix("END") {
                let rest = rest.trim_start();
                if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
                    return text[..bracket_open].trim_end().to_string();
                }
            }
        }
    }
    // Plain trailing "END<digits>" (case-insensitive, optional spaces before digits).
    let upper = text.to_uppercase();
    if let Some(idx) = upper.rfind("END") {
        let orig_rest = &text[idx + 3..];
        let trimmed_rest = orig_rest.trim();
        if !trimmed_rest.is_empty() && trimmed_rest.chars().all(|c| c.is_ascii_digit()) {
            return text[..idx].trim_end().to_string();
        }
    }
    text.to_string()
}

/// Replace small numeric slice limits with `<N>` placeholders.
fn normalize_slice_limits(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < chars.len() {
        // `-n <digits>` (also tolerates `-n<digits>`)
        if chars[i] == '-' && i + 1 < chars.len() && chars[i + 1] == 'n' {
            let mut j = i + 2;
            if j < chars.len() && chars[j] == ' ' {
                j += 1;
            }
            let num_start = j;
            let mut num_end = num_start;
            while num_end < chars.len() && chars[num_end].is_ascii_digit() {
                num_end += 1;
            }
            if num_end > num_start && num_end - num_start <= 4 {
                out.push_str("-n <N>");
                i = num_end;
                continue;
            }
        }
        // `cut -c1-<digits>` (also tolerates spaces: `cut -c 1-<digits>`)
        if i + 2 < chars.len() && chars[i] == 'c' && chars[i + 1] == 'u' && chars[i + 2] == 't' {
            let mut j = i + 3;
            while j < chars.len() && chars[j] == ' ' {
                j += 1;
            }
            if j + 1 < chars.len() && chars[j] == '-' && chars[j + 1] == 'c' {
                let mut k = j + 2;
                while k < chars.len() && chars[k] == ' ' {
                    k += 1;
                }
                // Expect "1-<digits>" (start is always 1 for char slices).
                if k + 1 < chars.len() && chars[k] == '1' && chars[k + 1] == '-' {
                    let mut d = k + 2;
                    let num_end = d;
                    while d < chars.len() && chars[d].is_ascii_digit() {
                        d += 1;
                    }
                    if d > num_end && d - num_end <= 4 {
                        out.push_str("cut -c1-<N>");
                        i = d;
                        continue;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }

    // 4. Sort JSON object keys when the (canonicalized) text is a JSON object,
    // so semantically identical arguments with different key order collide.
    let trimmed = out.trim_start();
    if trimmed.starts_with('{') {
        if let Ok(parsed) = serde_json::from_str::<Value>(&out) {
            let sorted = sort_json_keys(parsed);
            return serde_json::to_string(&sorted).unwrap_or(out);
        }
    }

    out
}

/// Recursively sort object keys so identical JSON with different key order
/// canonicalizes to the same string.
fn sort_json_keys(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted: Map<String, Value> = Map::new();
            let mut keys: Vec<String> = map.keys().cloned().collect();
            keys.sort();
            for k in keys {
                if let Some(v) = map.get(&k) {
                    sorted.insert(k, sort_json_keys(v.clone()));
                }
            }
            Value::Object(sorted)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sort_json_keys).collect()),
        other => other,
    }
}

/// Step 4.1a: Token-set Jaccard similarity between two canonicalized strings.
/// `jaccard_similarity("cat dog", "cat bird") == 0.5`.
#[allow(dead_code)]
pub fn jaccard_similarity(a: &str, b: &str) -> f64 {
    let set_a: HashSet<&str> = a.split_whitespace().collect();
    let set_b: HashSet<&str> = b.split_whitespace().collect();
    if set_a.is_empty() && set_b.is_empty() {
        return 1.0;
    }
    let intersection = set_a.intersection(&set_b).count();
    let union = set_a.union(&set_b).count();
    if union == 0 {
        0.0
    } else {
        intersection as f64 / union as f64
    }
}

/// Step 4.1a: 4D state-delta fingerprint of a tool call:
/// `(action_class, target_resource, normalized_obs_or_error_hash, state_delta)`.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StateDeltaFingerprint {
    pub action_class: ToolClass,
    pub target_resource: String,
    pub obs_or_error_hash: String,
    pub state_delta: String,
}

#[allow(dead_code)]
impl StateDeltaFingerprint {
    /// Build a fingerprint from raw parts; each part is canonicalized/hashed.
    pub fn new(
        action_class: ToolClass,
        target_resource: &str,
        obs_or_error: &str,
        state_delta: &str,
    ) -> Self {
        Self {
            action_class,
            target_resource: canonicalize_text(target_resource),
            obs_or_error_hash: format!("{:016x}", stable_hash(&canonicalize_text(obs_or_error))),
            state_delta: canonicalize_text(state_delta),
        }
    }

    /// Compact single-line rendering used in warnings and dead-end ledgers.
    pub fn to_key(&self) -> String {
        format!(
            "{:?}|{}|{}|{}",
            self.action_class, self.target_resource, self.obs_or_error_hash, self.state_delta
        )
    }
}

/// FNV-1a 64-bit hash (deterministic across runs; used only for fingerprint keys).
#[allow(dead_code)]
fn stable_hash(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Lightweight signal exposed to the executor when the zero-progress escalation fires.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StuckSignal {
    /// How many consecutive zero-progress repeats were observed (3 or 5 at fire time).
    pub repeat_count: usize,
    /// Human-readable reason for the signal (`pattern_banned` or `strategy_reset`).
    pub reason: String,
    /// Canonical patterns that have been banned for this stuck episode.
    pub banned_patterns: Vec<String>,
}

/// Internal state for the zero-progress (4D) escalation ladder.
#[derive(Clone, Debug, Default)]
struct ZeroProgressState {
    /// Recent canonical fingerprints of calls (bounded window), format "<tool>|<canonical>".
    recent: Vec<String>,
    /// Consecutive zero-progress repeats of a near-identical same-class call.
    repeat_count: usize,
    /// Canonical patterns banned for the current stuck episode.
    banned_patterns: Vec<String>,
    /// Step 4.2b: Recent observation hashes to distinguish "new content = progress" from loops.
    recent_obs_hashes: Vec<String>,
    /// Step 4.2b: Total Strategy-Resets fired this turn (capped at MAX_STRATEGY_RESETS).
    strategy_reset_count: usize,
    /// Step 4.2c-3a: Cumulative zero-progress warnings emitted this turn. NOT reset when an
    /// unrelated tool call interleaves and clears the consecutive streak — once it reaches
    /// MAX_CUMULATIVE_4D_WARNINGS the ladder trips the breaker to stop the agent spinning.
    total_4d_warnings: usize,
}

impl ZeroProgressState {
    fn reset(&mut self) {
        self.recent.clear();
        self.repeat_count = 0;
        self.banned_patterns.clear();
        self.recent_obs_hashes.clear();
        // Note: strategy_reset_count and total_4d_warnings are NOT cleared here —
        // they persist for the turn.
    }

    /// Step 4.2b: Reset only the repeat streak (called after a Strategy-Reset pivot).
    fn reset_streak(&mut self) {
        self.recent.clear();
        self.repeat_count = 0;
        // Keep banned_patterns, strategy_reset_count and total_4d_warnings —
        // they persist for the turn.
    }
}

/// Thresholds for the zero-progress escalation ladder.
const JACCARD_THRESHOLD: f64 = 0.85;
const RECENT_WINDOW: usize = 12;
const WARN_AT_REPEATS: usize = 3;
const RESET_AT_REPEATS: usize = 5;
/// Step 4.2b: Maximum Strategy-Resets per turn before cleanly halting.
const MAX_STRATEGY_RESETS: usize = 2;
/// Step 4.2c-3a: Cumulative zero-progress warnings per turn before the breaker trips,
/// even when unrelated tool calls keep resetting the consecutive streak.
const MAX_CUMULATIVE_4D_WARNINGS: usize = 4;

/// Internal state for the consecutive identical-call breaker.
#[derive(Clone, Debug, Default)]
struct ConsecutiveState {
    last_signature: Option<String>,
    count: usize,
}

/// Internal state for the alternating-cycle breaker.
#[derive(Clone, Debug, Default)]
struct CycleState {
    history: Vec<String>,
}

/// Internal state for the stagnant-diff / no-op mutation breaker.
#[derive(Clone, Debug, Default)]
struct StagnationState {
    /// Map from target_path to consecutive failure/no-op count.
    path_counts: HashMap<String, usize>,
}

/// Deterministic state machine that detects and breaks agent loops.
///
/// Three independent breakers:
/// 1. **Consecutive identical call** (`A -> A -> A`): 2nd identical returns `WarnAndRedirect`,
///    3rd returns `TripBreaker`.
/// 2. **Alternating cycle** (`A -> B -> A -> B` and 3-step `A -> B -> C -> A -> B -> C`):
///    detects repeating 2-step or 3-step patterns; warns on 2nd full cycle, trips on 3rd.
/// 3. **Stagnant-diff / no-op mutation**: 2nd consecutive stagnant/failed mutation on the same
///    path returns `WarnAndRedirect`, 3rd returns `TripBreaker`.
///
/// A distinct successful mutating edit on a new signature or explicit [`reset_stagnation`] clears
/// consecutive failure streaks without erasing cycle history.
#[derive(Clone, Debug, Default)]
pub struct AgentLoopGuard {
    consecutive: ConsecutiveState,
    cycle: CycleState,
    stagnation: StagnationState,
    /// Step 4.1a: zero-progress (4D) escalation state.
    zero_progress: ZeroProgressState,
}

impl AgentLoopGuard {
    /// Create a new guard with empty state.
    pub fn new() -> Self {
        Self::default()
    }

    /// Evaluate a tool-call record and return the verdict.
    ///
    /// This is the main entry point and MUST be called exactly once per tool invocation
    /// (before or after executing the tool). Calling it twice for the same call double-counts
    /// the signature and produces false "repeating the exact same tool call" warnings.
    pub fn evaluate(&mut self, record: &ToolCallRecord) -> GuardVerdict {
        // Step 4.2c-4: Use canonicalize_tool_args for the signature so distinct project_files
        // reads (start_line/end_line), searches (query/pattern), and edits (old_text/new_text
        // hashes) never collide into a false Alternating cycle.
        let signature = canonicalize_tool_args(&record.tool, &Value::String(record.args_fingerprint.clone()));

        // 1. Alternating-cycle breaker (check first to avoid false consecutive triggers).
        let cycle_verdict = self.check_cycle(&signature);
        if let Some(verdict) = cycle_verdict {
            return verdict;
        }

        // 2. Consecutive identical-call breaker.
        let consecutive_verdict = self.check_consecutive(&signature);
        if let Some(verdict) = consecutive_verdict {
            return verdict;
        }

        // 3. Stagnant-diff / no-op mutation breaker.
        // Sprint 4C-5: only consult the stagnation breaker for records whose outcome is
        // already KNOWN (post-execution records). A pre-execution record has
        // succeeded == false merely because it has not run yet; counting it would trip
        // "Stagnant mutations on '<file>' detected 3+ times" before an edit could run.
        // Pre-execution evaluate() still catches exact-repeat and alternating cycles via
        // the checkers above; genuine failed/no-op mutations are recorded post-execution
        // via record_mutation_outcome().
        if record.is_mutation && record.outcome_known {
            if let Some(verdict) = self.check_stagnation(record) {
                return verdict;
            }
        }

        // Update state for next iteration.
        self.update_state(record, &signature);

        GuardVerdict::Allow
    }

    /// Step 4.2c-7: Decide whether a Loop-guard TripBreaker may be auto-recovered.
    /// When `auto_recover` is enabled, at most `max` (3) recoveries are allowed per
    /// turn; each call with `allowed == true` consumes one recovery. Returns false
    /// when the toggle is off or the cap is exhausted (the caller then pauses for
    /// Resume as before).
    pub fn allow_loop_auto_recovery(auto_recover: bool, recoveries_used: usize, max: usize) -> bool {
        auto_recover && recoveries_used < max
    }

    /// Step 4.2c-7: Clear the stuck streak/cycle state after an auto-recovery pivot so
    /// the model gets a fresh guard slate WITHOUT dropping stored evidence. The
    /// zero-progress ladder keeps its banned patterns and cumulative counters, which
    /// persist for the turn by design.
    pub fn reset_for_auto_recovery(&mut self) {
        self.consecutive = ConsecutiveState::default();
        self.cycle = CycleState::default();
        self.stagnation = StagnationState::default();
        self.zero_progress.reset_streak();
    }

    /// Reset all stagnation counters (consecutive failure streaks) without erasing cycle history.
    /// Call this after a distinct successful mutating edit on a new signature.
    pub fn reset_stagnation(&mut self) {
        self.stagnation.path_counts.clear();
        // Step 4.1a: a real state change also clears the zero-progress episode.
        self.zero_progress.reset();
    }

    /// Step 4.2b: Evaluate a call through the canonicalized 4D zero-progress ladder.
    ///
    /// Detects *near-identical* repeats that survive exact-signature checks: same tool class
    /// with Jaccard token similarity >= 0.85 (or an identical canonical pattern) AND the
    /// normalized observation hash also matches a prior return (new file content = progress).
    /// Escalation on consecutive zero-progress repeats:
    /// - 3 repeats: `WarnAndRedirect` + the pattern is banned,
    /// - 5 repeats: `TripBreaker` requesting a Strategy-Reset (capped at MAX_STRATEGY_RESETS per turn).
    ///
    /// Returns `Some((verdict, signal))` when the ladder fires, `None` otherwise.
    /// Call exactly once per tool invocation, after [`evaluate`].
    #[allow(dead_code)]
    pub fn evaluate_4d(
        &mut self,
        tool: &str,
        args: &Value,
        target_resource: Option<&str>,
        observation_or_error: Option<&str>,
        state_delta: Option<&str>,
    ) -> Option<(GuardVerdict, StuckSignal)> {
        let _ = (target_resource, state_delta);
        let canonical = canonicalize_tool_args(tool, args);
        let action_class = ToolClass::classify(tool, args);

        // Step 4.2c-1: Compute normalized observation hash for progress detection.
        let obs_hash = observation_or_error
            .map(|obs| format!("{:016x}", stable_hash(&canonicalize_text(obs))))
            .unwrap_or_default();

        // First observation of an episode: seed the window and count it as repeat #1.
        if self.zero_progress.recent.is_empty() {
            self.push_zero_progress_entry(action_class, &canonical);
            self.zero_progress.recent_obs_hashes.push(obs_hash.clone());
            self.zero_progress.repeat_count = 1;
            return None;
        }

        // Step 4.2c-1: Pair each call's (action_class, canonical, obs_hash) together inside the
        // recent window. Only increment repeat_count when the exact same canonical call returns
        // the exact same obs_hash (or error). Check for exact match within the same class.
        let is_repeat = self.is_zero_progress_repeat(action_class, &canonical);
        
        // For exact-match semantics: check if this exact (class, canonical) pair exists in recent window.
        let _class_key = format!("{:?}", action_class);
        let _entry_signature = format!("{}|{}", _class_key, canonical);
        let obs_matches_prior = self.zero_progress.recent_obs_hashes.contains(&obs_hash);

        // Only count as repeat if BOTH canonical match AND obs_hash match (same call, same result).
        // Step 4.2c-3a: when the streak is broken by an interleaved unrelated call whose
        // canonical was already BANNED this turn, the banned entry AND its prior obs hash
        // are RESTORED into the fresh windows so a returning repeat of the same stuck
        // pattern re-escalates immediately — otherwise the streak could never climb past 1
        // after an interleave and the cumulative warning cap would be unreachable.
        // Genuinely new content (unbanned canonical or unseen hash) still clears the windows.
        let returning_banned = !is_repeat
            && self.zero_progress.banned_patterns.iter().any(|p| p == &canonical);
        if !is_repeat || !obs_matches_prior {
            self.zero_progress.reset_streak();
            self.push_zero_progress_entry(action_class, &canonical);
            self.zero_progress.recent_obs_hashes.push(obs_hash);
            if returning_banned {
                self.zero_progress.repeat_count = WARN_AT_REPEATS;
                self.zero_progress.total_4d_warnings += 1;
                let count = self.zero_progress.repeat_count;
                if self.zero_progress.total_4d_warnings >= MAX_CUMULATIVE_4D_WARNINGS {
                    return Some((
                        GuardVerdict::TripBreaker(
                            "4D loop guard: 4 cumulative zero-progress warnings this turn — halting to avoid spinning.".into()
                        ),
                        StuckSignal {
                            repeat_count: count,
                            reason: "cumulative_cap".to_string(),
                            banned_patterns: self.zero_progress.banned_patterns.clone(),
                        },
                    ));
                }
                return Some((
                    GuardVerdict::WarnAndRedirect(format!(
                        "You are repeating a near-identical {} call ({} zero-progress repeats). \
                         This pattern has been banned: do NOT retry it. Change the approach or target.",
                        tool, count
                    )),
                    StuckSignal {
                        repeat_count: count,
                        reason: "pattern_banned".to_string(),
                        banned_patterns: self.zero_progress.banned_patterns.clone(),
                    },
                ));
            }
            self.zero_progress.repeat_count = 1;
            return None;
        }

        // Step 4.2c-3a: A returning BANNED pattern that matches BOTH canonical AND obs hash
        // is a repeat — increment the streak and check the cumulative warning cap ONLY when
        // the streak was previously broken by an interleave (repeat_count was reset below
        // WARN_AT_REPEATS). Otherwise fall through to the normal ladder so the existing
        // warn-at-3 / reset-at-5 semantics are preserved exactly.
        if returning_banned && obs_matches_prior && self.zero_progress.repeat_count < WARN_AT_REPEATS {
            self.zero_progress.repeat_count += 1;
            self.zero_progress.recent_obs_hashes.push(obs_hash);
            if self.zero_progress.recent_obs_hashes.len() > RECENT_WINDOW {
                let excess = self.zero_progress.recent_obs_hashes.len() - RECENT_WINDOW;
                self.zero_progress.recent_obs_hashes.drain(0..excess);
            }
            let count = self.zero_progress.repeat_count;
            if count >= WARN_AT_REPEATS {
                self.zero_progress.total_4d_warnings += 1;
                if self.zero_progress.total_4d_warnings >= MAX_CUMULATIVE_4D_WARNINGS {
                    return Some((
                        GuardVerdict::TripBreaker("4D loop guard: 4 cumulative zero-progress warnings this turn — halting to avoid spinning.".into()),
                        StuckSignal { repeat_count: count, reason: "cumulative_cap".to_string(), banned_patterns: self.zero_progress.banned_patterns.clone() }
                    ));
                }
                return Some((
                    GuardVerdict::WarnAndRedirect(format!(
                        "You are repeating a near-identical {} call ({} zero-progress repeats). \
                         This pattern has been banned: do NOT retry it. Change the approach or target.",
                        tool, count
                    )),
                    StuckSignal { repeat_count: count, reason: "pattern_banned".to_string(), banned_patterns: self.zero_progress.banned_patterns.clone() }
                ));
            }
            return None;
        }

        self.zero_progress.repeat_count += 1;
        self.zero_progress.recent_obs_hashes.push(obs_hash);
        // Bound the obs hash window.
        if self.zero_progress.recent_obs_hashes.len() > RECENT_WINDOW {
            let excess = self.zero_progress.recent_obs_hashes.len() - RECENT_WINDOW;
            self.zero_progress.recent_obs_hashes.drain(0..excess);
        }
        let count = self.zero_progress.repeat_count;

        // Ban the repeating pattern from the warn threshold onward.
        if count >= WARN_AT_REPEATS && !self.zero_progress.banned_patterns.iter().any(|p| p == &canonical) {
            self.zero_progress.banned_patterns.push(canonical.clone());
        }

        let verdict = if count >= RESET_AT_REPEATS {
            // Step 4.2b: Cap total Strategy-Resets per turn.
            self.zero_progress.strategy_reset_count += 1;
            if self.zero_progress.strategy_reset_count > MAX_STRATEGY_RESETS {
                // Cleanly halt with diagnostic summary instead of firing endlessly.
                GuardVerdict::TripBreaker(format!(
                    "Zero-progress loop detected: {} consecutive near-identical {} calls with no state change. \
                     Strategy-Reset limit reached ({} resets this turn). Halting to prevent infinite repetition. \
                     Diagnostic: the agent is stuck on a pattern that produces no new observations.",
                    count, tool, MAX_STRATEGY_RESETS
                ))
            } else {
                GuardVerdict::TripBreaker(format!(
                    "Zero-progress loop detected: {} consecutive near-identical {} calls with no state change. \
                     Strategy-Reset required (reset {}/{}): stop retrying this approach, re-plan from the dead-end ledger, and try a different strategy.",
                    count, tool, self.zero_progress.strategy_reset_count, MAX_STRATEGY_RESETS
                ))
            }
        } else if count >= WARN_AT_REPEATS {
            // Step 4.2c-3a: Track cumulative warnings for this turn. The counter is NOT
            // reset by reset_streak()/reset() (only a fresh turn clears it), so an agent
            // that keeps interleaving unrelated calls cannot spin forever below the ladder.
            self.zero_progress.total_4d_warnings += 1;
            if self.zero_progress.total_4d_warnings >= MAX_CUMULATIVE_4D_WARNINGS {
                GuardVerdict::TripBreaker("4D loop guard: 4 cumulative zero-progress warnings this turn — halting to avoid spinning.".into())
            } else {
                GuardVerdict::WarnAndRedirect(format!(
                    "You are repeating a near-identical {} call ({} zero-progress repeats). \
                     This pattern has been banned: do NOT retry it. Change the approach or target.",
                    tool, count
                ))
            }
        } else {
            return None;
        };

        let signal = StuckSignal {
            repeat_count: count,
            reason: if count >= RESET_AT_REPEATS {
                "strategy_reset".to_string()
            } else {
                "pattern_banned".to_string()
            },
            banned_patterns: self.zero_progress.banned_patterns.clone(),
        };
        Some((verdict, signal))
    }

    /// Step 4.2b: Reset the consecutive repeat streak after a Strategy-Reset pivot prompt
    /// is injected. This prevents the ladder from re-firing on unrelated tool calls.
    /// The banned patterns and strategy_reset_count persist for the turn — so a call whose
    /// pattern was already banned stays hard-blocked via [`Self::is_pattern_banned`] even
    /// right after the pivot (PC-W3-GUARD).
    #[allow(dead_code)]
    pub fn reset_after_strategy_pivot(&mut self) {
        self.zero_progress.reset_streak();
    }

    /// PC-W3-GUARD: Hard-block check for banned loop signatures.
    ///
    /// Returns `Some(banned_pattern)` when the canonicalized call matches a pattern in
    /// `zero_progress.banned_patterns` (banned at the warn threshold of the 4D ladder).
    /// The executor must NOT execute such a call: it should record a reasoning line and
    /// append a synthetic "BLOCKED" tool result instead.
    ///
    /// Matching is exact on the canonical form produced by [`canonicalize_tool_args`], so
    /// distinct `project_files` / `read_file` line ranges (different `start_line`/`end_line`
    /// coordinates are preserved verbatim in the canonical form) never collide unless the
    /// exact same call was specifically banned.
    pub fn is_pattern_banned(&self, tool: &str, args: &Value) -> Option<String> {
        let canonical = canonicalize_tool_args(tool, args);
        if self.zero_progress.banned_patterns.iter().any(|p| p == &canonical) {
            Some(canonical)
        } else {
            None
        }
    }

    /// Step 4.2b: Whether the Strategy-Reset cap has been reached (clean halt required).
    #[allow(dead_code)]
    pub fn strategy_reset_limit_reached(&self) -> bool {
        self.zero_progress.strategy_reset_count > MAX_STRATEGY_RESETS
    }

    /// Step 4.2c-3a: Cumulative zero-progress warnings emitted this turn. Persists even
    /// when unrelated tool calls reset the consecutive streak; exposed for tests and the
    /// executor's dead-end ledger.
    #[allow(dead_code)]
    pub fn total_4d_warnings(&self) -> usize {
        self.zero_progress.total_4d_warnings
    }

    /// Step 4.2c-1: Check whether a canonicalized call is a zero-progress repeat of a recent
    /// same-class call: identical canonical pattern OR Jaccard token similarity >= 0.85
    /// within the same tool class. For structured project_files calls, require exact canonical
    /// match (no fuzzy collision on distinct start_line/end_line or search/replace).
    fn is_zero_progress_repeat(&self, action_class: ToolClass, canonical: &str) -> bool {
        let class_key = format!("{:?}", action_class);
        for entry in &self.zero_progress.recent {
            // Entry format: "<class_key>|<canonical>".
            let Some((entry_class, entry_canonical)) = entry.split_once('|') else {
                continue;
            };
            if entry_class != class_key {
                continue;
            }
            // Exact match always counts.
            if entry_canonical == canonical {
                return true;
            }
            // For structured project_files calls, require exact match (no fuzzy Jaccard).
            if matches!(action_class, ToolClass::ProjectRead | ToolClass::ProjectWrite) {
                continue;
            }
            // Fuzzy match for other tool classes.
            if jaccard_similarity(entry_canonical, canonical) >= JACCARD_THRESHOLD {
                return true;
            }
        }
        false
    }

    /// Step 4.1a: Push a class-scoped canonical entry into the bounded zero-progress window.
    fn push_zero_progress_entry(&mut self, action_class: ToolClass, canonical: &str) {
        let entry = format!("{:?}|{}", action_class, canonical);
        self.zero_progress.recent.push(entry);
        if self.zero_progress.recent.len() > RECENT_WINDOW {
            let excess = self.zero_progress.recent.len() - RECENT_WINDOW;
            self.zero_progress.recent.drain(0..excess);
        }
    }

    /// Step 4.1a: Current banned patterns (empty when not stuck). Exposed for the
    /// executor's dead-end ledger and resume packets.
    #[allow(dead_code)]
    pub fn banned_patterns(&self) -> &[String] {
        &self.zero_progress.banned_patterns
    }

    /// Step 4.1a: Current consecutive zero-progress repeat count.
    #[allow(dead_code)]
    pub fn zero_progress_count(&self) -> usize {
        self.zero_progress.repeat_count
    }

    /// Sprint 4C-5: Record the outcome of an EXECUTED mutation after the fact.
    ///
    /// Stagnation must only count mutations that actually ran and failed (or were no-ops).
    /// The pre-execution [`evaluate`] call can never know the outcome, so it must not
    /// increment stagnation counters itself (that produced false "Stagnant mutations on
    /// '<file>' detected 3+ times" trips before an edit could even run). This method is
    /// the single place where a failed or no-op executed mutation is recorded:
    /// - `succeeded == false` or `noop == true` with a target path: increment that
    ///   path's consecutive failure streak (2nd -> warn, 3rd -> trip on the NEXT
    ///   pre-execution check).
    /// - `succeeded == true`: clear the streak for that path.
    ///
    /// Returns `Some(verdict)` when the recorded outcome should immediately redirect or
    /// halt the loop (2nd+ consecutive failure), otherwise `None`.
    pub fn record_mutation_outcome(&mut self, target_path: Option<&str>, succeeded: bool, noop: bool) -> Option<GuardVerdict> {
        let Some(path) = target_path else {
            return None;
        };
        if succeeded && !noop {
            self.stagnation.path_counts.remove(path);
            // Step 4.2c-4: Clear cycle history on successful mutation so legitimate
            // read -> edit -> read-back verification flows do not trip Alternating cycle.
            self.cycle.history.clear();
            return None;
        }
        let count = self.stagnation.path_counts.entry(path.to_string()).or_insert(0);
        *count += 1;
        match *count {
            2 => Some(GuardVerdict::WarnAndRedirect(
                format!("You have made 2 consecutive stagnant or failed mutations on '{}'. Re-read the target lines or change your approach.", path),
            )),
            3.. => Some(GuardVerdict::TripBreaker(
                format!("Stagnant mutations on '{}' detected 3+ times. The loop has been stopped to prevent infinite repetition.", path),
            )),
            _ => None,
        }
    }

    /// Check whether a tool call is a no-op mutation (identical search/replace or old/new payloads).
    ///
    /// Catches:
    /// - `project_files` `replace` where `old_text == new_text`
    /// - `project_files` `search` where `search == replace`
    /// - Any tool where the mutation arguments are identical to the previous call.
    pub fn is_noop_mutation(tool: &str, args: &Value) -> bool {
        if tool != "project_files" {
            return false;
        }
        let action = args.get("action").and_then(Value::as_str).unwrap_or("");
        match action {
            "replace" => {
                let old_text = args.get("old_text").and_then(Value::as_str).unwrap_or("");
                let new_text = args.get("new_text").and_then(Value::as_str).unwrap_or("");
                old_text == new_text
            }
            "search" => {
                // If "search" action has a "replace" field that equals the search query, it's a no-op.
                let query = args.get("query").and_then(Value::as_str).unwrap_or("");
                let replace = args.get("replace").and_then(Value::as_str).unwrap_or("");
                query == replace
            }
            _ => false,
        }
    }

    /// Check the consecutive identical-call breaker.
    ///
    /// Returns `Some(verdict)` if the breaker triggers, `None` otherwise.
    /// Skips triggering if we're in an alternating cycle pattern (A -> B -> A -> B).
    fn check_consecutive(&mut self, signature: &str) -> Option<GuardVerdict> {
        // Don't trigger consecutive breaker if we're in an alternating cycle pattern.
        // Check if the last 3 entries form an alternating pattern with the current signature.
        let len = self.cycle.history.len();
        if len >= 3 {
            let prev = &self.cycle.history[len - 2];
            let prev_prev = &self.cycle.history[len - 3];
            // If prev != prev_prev and signature == prev_prev, we're in an alternating pattern.
            if prev != prev_prev && signature == prev_prev {
                self.consecutive.count = 0;
                return None;
            }
        }

        if self.consecutive.last_signature.as_deref() == Some(signature) {
            self.consecutive.count += 1;
            match self.consecutive.count {
                1 => Some(GuardVerdict::WarnAndRedirect(
                    "You are repeating the exact same tool call. Do NOT repeat it. Change the arguments or call a different tool.".into(),
                )),
                2.. => Some(GuardVerdict::TripBreaker(
                    "Consecutive identical tool call detected. The loop has been stopped to prevent infinite repetition.".into(),
                )),
                _ => None,
            }
        } else {
            self.consecutive.count = 0;
            None
        }
    }

    /// Check the alternating-cycle breaker.
    ///
    /// Detects repeating 2-step or 3-step patterns (e.g. `A -> B -> A -> B` or
    /// `A -> B -> C -> A -> B -> C`). Warns on the 2nd full cycle, trips on the 3rd.
    ///
    /// Returns `Some(verdict)` if the breaker triggers, `None` otherwise.
    fn check_cycle(&mut self, signature: &str) -> Option<GuardVerdict> {
        self.cycle.history.push(signature.to_string());
        let len = self.cycle.history.len();

        // Check for 2-step cycle: A -> B -> A -> B
        // Only check on even-length histories (complete cycles)
        if len >= 4 && len % 2 == 0 {
            let a = &self.cycle.history[len - 4];
            let b = &self.cycle.history[len - 3];
            let c = &self.cycle.history[len - 2];
            let d = &self.cycle.history[len - 1];
            if a == c && b == d && a != b {
                // We've seen A -> B -> A -> B pattern.
                // Count how many complete 2-step cycles we have.
                // For len=4 (A,B,A,B): 2 full cycles -> warn
                // For len=6 (A,B,A,B,A,B): 3 full cycles -> trip
                let full_cycles = len / 2;
                match full_cycles {
                    2 => {
                        return Some(GuardVerdict::WarnAndRedirect(
                            "You are stuck in an alternating cycle (A -> B -> A -> B). Break the pattern by taking a different action.".into(),
                        ));
                    }
                    3.. => {
                        return Some(GuardVerdict::TripBreaker(
                            "Alternating cycle detected (A -> B -> A -> B repeated 3+ times). The loop has been stopped.".into(),
                        ));
                    }
                    _ => {}
                }
            }
        }

        // Check for 3-step cycle: A -> B -> C -> A -> B -> C
        if len >= 6 {
            let a = &self.cycle.history[len - 6];
            let b = &self.cycle.history[len - 5];
            let c = &self.cycle.history[len - 4];
            let d = &self.cycle.history[len - 3];
            let e = &self.cycle.history[len - 2];
            let f = &self.cycle.history[len - 1];
            if a == d && b == e && c == f && (a != b || b != c) {
                // We've seen A -> B -> C -> A -> B -> C pattern.
                // Count how many complete 3-step cycles: (len - 3) / 3
                let full_cycles = (len - 3) / 3;
                match full_cycles {
                    2 => {
                        return Some(GuardVerdict::WarnAndRedirect(
                            "You are stuck in a 3-step cycle (A -> B -> C -> A -> B -> C). Break the pattern by taking a different action.".into(),
                        ));
                    }
                    3.. => {
                        return Some(GuardVerdict::TripBreaker(
                            "3-step cycle detected (A -> B -> C repeated 3+ times). The loop has been stopped.".into(),
                        ));
                    }
                    _ => {}
                }
            }
        }

        None
    }

    /// Check the stagnant-diff / no-op mutation breaker.
    ///
    /// Tracks repeated failed or no-op mutations against the same `target_path`:
    /// - 2nd consecutive stagnant/failed mutation on the same path: `WarnAndRedirect`
    /// - 3rd: `TripBreaker`
    ///
    /// Returns `Some(verdict)` if the breaker triggers, `None` otherwise.
    fn check_stagnation(&mut self, record: &ToolCallRecord) -> Option<GuardVerdict> {
        let Some(path) = record.target_path.as_deref() else {
            return None;
        };

        let count = self.stagnation.path_counts.entry(path.to_string()).or_insert(0);
        *count += 1;

        match *count {
            2 => Some(GuardVerdict::WarnAndRedirect(
                format!("You have made 2 consecutive stagnant or failed mutations on '{}'. Re-read the target lines or change your approach.", path),
            )),
            3.. => Some(GuardVerdict::TripBreaker(
                format!("Stagnant mutations on '{}' detected 3+ times. The loop has been stopped to prevent infinite repetition.", path),
            )),
            _ => None,
        }
    }

    /// Update internal state after a successful evaluation.
    fn update_state(&mut self, record: &ToolCallRecord, signature: &str) {
        // Update consecutive state.
        if self.consecutive.last_signature.as_deref() == Some(signature) {
            // Already counted in check_consecutive.
        } else {
            self.consecutive.last_signature = Some(signature.to_string());
            self.consecutive.count = 0;
        }

        // Update stagnation state: reset count for this path on success.
        if record.succeeded && record.is_mutation {
            if let Some(path) = record.target_path.as_deref() {
                self.stagnation.path_counts.remove(path);
            }
        }

        // Step 4.1a: feed the zero-progress window so near-identical repeats escalate.
        let action_class = ToolClass::classify(&record.tool, &Value::Null);
        self.push_zero_progress_entry(action_class, &record.args_fingerprint);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_varied_tool_calls_return_allow() {
        let mut guard = AgentLoopGuard::new();
        let r1 = ToolCallRecord::pre_execution("project_files", "read:file1", Some("file1.txt".into()), false);
        let r2 = ToolCallRecord::pre_execution("project_files", "read:file2", Some("file2.txt".into()), false);
        assert_eq!(guard.evaluate(&r1), GuardVerdict::Allow);
        assert_eq!(guard.evaluate(&r2), GuardVerdict::Allow);
    }

    #[test]
    fn test_consecutive_identical_calls_warn_then_trip() {
        let mut guard = AgentLoopGuard::new();
        let r = ToolCallRecord::pre_execution("project_files", "read:file1", Some("file1.txt".into()), false);
        assert_eq!(guard.evaluate(&r), GuardVerdict::Allow);
        match guard.evaluate(&r) {
            GuardVerdict::WarnAndRedirect(_) => {}
            _ => panic!("Expected WarnAndRedirect on 2nd identical call"),
        }
        match guard.evaluate(&r) {
            GuardVerdict::TripBreaker(_) => {}
            _ => panic!("Expected TripBreaker on 3rd identical call"),
        }
    }

    #[test]
    fn test_alternating_2_step_cycle_warns_then_trips() {
        let mut guard = AgentLoopGuard::new();
        let a = ToolCallRecord::pre_execution("read", "a", None, false);
        let b = ToolCallRecord::pre_execution("search", "b", None, false);
        // 1st full cycle: A -> B (allow)
        assert_eq!(guard.evaluate(&a), GuardVerdict::Allow);
        assert_eq!(guard.evaluate(&b), GuardVerdict::Allow);
        // 2nd full cycle: A -> B (warn on the 4th call)
        assert_eq!(guard.evaluate(&a), GuardVerdict::Allow);
        match guard.evaluate(&b) {
            GuardVerdict::WarnAndRedirect(_) => {} // Cycle warning on 4th call.
            _ => panic!("Expected WarnAndRedirect on 2nd full cycle (4th call)"),
        }
        // 3rd full cycle: A -> B (trip on the 6th call)
        assert_eq!(guard.evaluate(&a), GuardVerdict::Allow);
        match guard.evaluate(&b) {
            GuardVerdict::TripBreaker(_) => {}
            _ => panic!("Expected TripBreaker on 3rd full cycle (6th call)"),
        }
    }

    #[test]
    fn test_distinct_project_files_slices_do_not_trip_cycle() {
        // Step 4.2c-4: Distinct project_files reads with different line ranges should not
        // collide into a false Alternating cycle.
        let mut guard = AgentLoopGuard::new();
        let read1 = ToolCallRecord::pre_execution("project_files", &canonicalize_tool_args("project_files", &json!({"action": "read", "path": "test.rs", "start_line": 1, "end_line": 50})), Some("test.rs"), false);
        let read2 = ToolCallRecord::pre_execution("project_files", &canonicalize_tool_args("project_files", &json!({"action": "read", "path": "test.rs", "start_line": 51, "end_line": 100})), Some("test.rs"), false);
        let read3 = ToolCallRecord::pre_execution("project_files", &canonicalize_tool_args("project_files", &json!({"action": "read", "path": "test.rs", "start_line": 101, "end_line": 150})), Some("test.rs"), false);
        
        // These should all be allowed without tripping the cycle breaker.
        assert_eq!(guard.evaluate(&read1), GuardVerdict::Allow);
        assert_eq!(guard.evaluate(&read2), GuardVerdict::Allow);
        assert_eq!(guard.evaluate(&read3), GuardVerdict::Allow);
    }

    #[test]
    fn test_read_edit_readback_flow_does_not_trip_cycle() {
        // Step 4.2c-4: A legitimate read -> successful replace -> read-back verification flow
        // should not trip Alternating cycle because the mutation clears cycle history.
        let mut guard = AgentLoopGuard::new();
        
        // Read the file.
        let read1 = ToolCallRecord::pre_execution("project_files", &canonicalize_tool_args("project_files", &json!({"action": "read", "path": "test.rs"})), Some("test.rs"), false);
        assert_eq!(guard.evaluate(&read1), GuardVerdict::Allow);
        
        // Replace content (mutation).
        let replace = ToolCallRecord::pre_execution("project_files", &canonicalize_tool_args("project_files", &json!({"action": "replace", "path": "test.rs", "old_text": "old", "new_text": "new"})), Some("test.rs"), true);
        assert_eq!(guard.evaluate(&replace), GuardVerdict::Allow);
        
        // Record the successful mutation outcome (this clears cycle history).
        let _ = guard.record_mutation_outcome(Some("test.rs"), true, false);
        
        // Read back to verify.
        let read2 = ToolCallRecord::pre_execution("project_files", &canonicalize_tool_args("project_files", &json!({"action": "read", "path": "test.rs"})), Some("test.rs"), false);
        assert_eq!(guard.evaluate(&read2), GuardVerdict::Allow);
    }

    // ── PC-W3-GUARD: banned-pattern hard-block tests ──────────────────────────

    #[test]
    fn pc_w3_guard_banned_run_command_blocks_even_after_strategy_reset() {
        // Drive the 4D zero-progress ladder far enough to ban the exact run_command
        // signature (warn-at-3 bans it; 5 repeats trip Strategy-Reset), then pivot via
        // reset_after_strategy_pivot and confirm the ban persists.
        let mut guard = AgentLoopGuard::new();
        let args = json!({"command": "cargo build 2>&1 | Select-Object -Last 30"});
        let canonical = canonicalize_tool_args("run_command", &args);

        // Repeat the identical failing call with the same observation hash until the
        // ladder bans the pattern (warn threshold) — evaluate_4d returns Some on fire.
        let mut banned = false;
        for _ in 0..12 {
            if let Some((verdict, _signal)) = guard.evaluate_4d(
                "run_command",
                &args,
                None,
                Some("error: link error E0425"),
                None,
            ) {
                match verdict {
                    GuardVerdict::Allow => {}
                    _ => { banned = true; break; }
                }
            }
        }
        assert!(banned, "expected the ladder to warn/trip on a repeated failing command");
        assert!(
            guard.zero_progress.banned_patterns.contains(&canonical),
            "expected canonical signature to be banned, got {:?}",
            guard.zero_progress.banned_patterns
        );

        // Strategy-Reset clears the streak but must keep the ban intact.
        guard.reset_after_strategy_pivot();
        assert_eq!(guard.zero_progress.repeat_count, 0, "streak must reset for a fresh pivot chance");
        assert!(
            guard.zero_progress.banned_patterns.contains(&canonical),
            "banned_patterns must survive reset_after_strategy_pivot"
        );

        // The already-failed command is now hard-blocked, not executed.
        assert_eq!(guard.is_pattern_banned("run_command", &args), Some(canonical.clone()));
    }

    #[test]
    fn pc_w3_guard_distinct_read_file_ranges_not_blocked() {
        // Distinct read_file line ranges (1-50 vs 51-100) must never be falsely
        // blocked, even when other patterns are banned.
        let mut guard = AgentLoopGuard::new();
        guard.zero_progress.banned_patterns.push(
            canonicalize_tool_args("run_command", &json!({"command": "cargo build"})),
        );

        let range_a = json!({"path": "src/lib.rs", "start_line": 1, "end_line": 50});
        let range_b = json!({"path": "src/lib.rs", "start_line": 51, "end_line": 100});
        assert_eq!(guard.is_pattern_banned("read_file", &range_a), None, "range 1-50 must not be blocked");
        assert_eq!(guard.is_pattern_banned("read_file", &range_b), None, "range 51-100 must not be blocked");
        // Distinct project_files ranges likewise never collide.
        let read_a = json!({"action": "read", "path": "src/lib.rs", "start_line": 1, "end_line": 50});
        let read_b = json!({"action": "read", "path": "src/lib.rs", "start_line": 51, "end_line": 100});
        assert_eq!(guard.is_pattern_banned("project_files", &read_a), None);
        assert_eq!(guard.is_pattern_banned("project_files", &read_b), None);
        // Canonical forms of the two ranges must differ.
        assert_ne!(
            canonicalize_tool_args("read_file", &range_a),
            canonicalize_tool_args("read_file", &range_b)
        );
    }

    #[test]
    fn test_identical_search_replace_caught_as_noop_mutation() {
        let args = json!({
            "action": "replace",
            "old_text": "hello",
            "new_text": "hello"
        });
        assert!(AgentLoopGuard::is_noop_mutation("project_files", &args));

        let args2 = json!({
            "action": "replace",
            "old_text": "hello",
            "new_text": "world"
        });
        assert!(!AgentLoopGuard::is_noop_mutation("project_files", &args2));
    }

    #[test]
    fn test_successful_different_call_resets_consecutive_counter() {
        let mut guard = AgentLoopGuard::new();
        let r1 = ToolCallRecord::pre_execution("project_files", "read:file1", Some("file1.txt".into()), false);
        let r2 = ToolCallRecord::pre_execution("project_files", "read:file2", Some("file2.txt".into()), false);
        assert_eq!(guard.evaluate(&r1), GuardVerdict::Allow);
        match guard.evaluate(&r1) {
            GuardVerdict::WarnAndRedirect(_) => {}
            _ => panic!("Expected WarnAndRedirect on 2nd identical call"),
        }
        // Different call resets the counter.
        assert_eq!(guard.evaluate(&r2), GuardVerdict::Allow);
        // Now r1 again should be Allow (counter was reset).
        assert_eq!(guard.evaluate(&r1), GuardVerdict::Allow);
    }

    /// Bug-1 regression: the executor previously evaluated the guard twice per tool call
    /// (pre-exec + post-exec), so the FIRST call of a turn already looked like a repeat.
    /// With exactly one evaluation per call the sequence must be:
    /// 1st call -> Allow, 2nd identical -> WarnAndRedirect, 3rd identical -> TripBreaker.
    /// (An intervening DIFFERENT tool resets the consecutive counter, so the repeat test
    /// uses back-to-back identical calls, matching the real double-call loop.)
    #[test]
    fn test_first_call_allowed_then_identical_repeat_warns_then_trips() {
        let mut guard = AgentLoopGuard::new();
        let connections = ToolCallRecord::pre_execution("project_connections", "{}", None, false);
        // 1st call to project_connections: Allow, no warning.
        assert_eq!(guard.evaluate(&connections), GuardVerdict::Allow);
        // A different tool after it: Allow (and it resets the consecutive counter).
        let listing = ToolCallRecord::pre_execution("list_project_tools", "{\"connection_id\":\"godot\"}", None, false);
        assert_eq!(guard.evaluate(&listing), GuardVerdict::Allow);
        // Back-to-back identical calls: 2nd identical -> WarnAndRedirect, 3rd -> TripBreaker.
        assert_eq!(guard.evaluate(&connections), GuardVerdict::Allow);
        match guard.evaluate(&connections) {
            GuardVerdict::WarnAndRedirect(_) => {}
            _ => panic!("Expected WarnAndRedirect on 2nd identical call"),
        }
        match guard.evaluate(&connections) {
            GuardVerdict::TripBreaker(_) => {}
            _ => panic!("Expected TripBreaker on 3rd identical call"),
        }
    }

    /// Bug-1 regression (schema-retry): a call that fails schema validation and is corrected
    /// with valid arguments on the next attempt must NOT be penalized as an identical repeat.
    /// Different arguments produce a different signature, so the corrected call is Allow.
    #[test]
    fn test_schema_correction_with_different_args_is_not_penalized() {
        let mut guard = AgentLoopGuard::new();
        let malformed = ToolCallRecord::pre_execution("call_project_tool", "{\"tool_name\":\"create_scene\"}", None, true);
        // First (malformed) attempt: Allow (it is the first time this signature is seen).
        assert_eq!(guard.evaluate(&malformed), GuardVerdict::Allow);
        // Corrected attempt with valid arguments: a DIFFERENT signature, so Allow.
        let corrected = ToolCallRecord::pre_execution("call_project_tool", "{\"tool_name\":\"create_scene\",\"arguments\":{\"scene_path\":\"res://main.tscn\"}}", None, true);
        assert_eq!(guard.evaluate(&corrected), GuardVerdict::Allow);
        // Repeating the corrected call identically is what must warn.
        match guard.evaluate(&corrected) {
            GuardVerdict::WarnAndRedirect(_) => {}
            _ => panic!("Expected WarnAndRedirect on 2nd identical corrected call"),
        }
    }

    /// Sprint 4C-5 test 1: is_mutation_tool_call classifies read-only vs mutating calls
    /// purely from tool name + arguments (zero app-specific logic).
    #[test]
    fn test_is_mutation_tool_call_classification() {
        // project_files read-only actions are NOT mutations.
        for action in ["read", "list", "search"] {
            assert!(
                !is_mutation_tool_call("project_files", &json!({"action": action, "path": "foo.rs"})),
                "project_files({action}) must not be a mutation"
            );
        }
        // project_files mutating actions ARE mutations.
        for action in ["write", "replace", "apply_diff", "delete", "move", "mkdir", "create"] {
            assert!(
                is_mutation_tool_call("project_files", &json!({"action": action, "path": "foo.rs"})),
                "project_files({action}) must be a mutation"
            );
        }
        // call_project_tool: effect decides.
        assert!(!is_mutation_tool_call("call_project_tool", &json!({"tool_name": "get_node", "effect": "read"})));
        assert!(is_mutation_tool_call("call_project_tool", &json!({"tool_name": "add_node", "effect": "write"})));
        // git_worktree_sandbox: create/cleanup mutate; inspect_diff/run_gates do not.
        assert!(!is_mutation_tool_call("git_worktree_sandbox", &json!({"action": "inspect_diff"})));
        assert!(!is_mutation_tool_call("git_worktree_sandbox", &json!({"action": "run_gates"})));
        assert!(is_mutation_tool_call("git_worktree_sandbox", &json!({"action": "create"})));
        assert!(is_mutation_tool_call("git_worktree_sandbox", &json!({"action": "cleanup"})));
        // Always-mutating tools.
        assert!(is_mutation_tool_call("ssh_action", &json!({})));
        assert!(is_mutation_tool_call("desktop_action", &json!({})));
        assert!(is_mutation_tool_call("clone_repository", &json!({})));
        // Unknown tools are not mutations.
        assert!(!is_mutation_tool_call("universal_web_search", &json!({"query": "x"})));
    }

    /// Sprint 4C-5 test 2: a read-then-edit sequence on the same file must never warn or
    /// trip stagnation. Reads are not mutations; a successful edit resets the streak.
    #[test]
    fn test_read_then_edit_sequence_never_trips_stagnation() {
        let mut guard = AgentLoopGuard::new();
        // 1. Read foo.rs (pre-execution record, then success recorded).
        let read = ToolCallRecord::pre_execution("project_files", "read:foo.rs", Some("foo.rs".into()), false);
        assert_eq!(guard.evaluate(&read), GuardVerdict::Allow);
        assert_eq!(guard.record_mutation_outcome(Some("foo.rs"), true, false), None);
        // 2. Replace foo.rs (real mutation, succeeds) — no warning, no trip.
        let replace = ToolCallRecord::pre_execution("project_files", "replace:foo.rs:v1", Some("foo.rs".into()), true);
        assert_eq!(guard.evaluate(&replace), GuardVerdict::Allow);
        assert_eq!(guard.record_mutation_outcome(Some("foo.rs"), true, false), None);
        // 3. Write foo.rs after the real success — still Allow, no stagnation.
        let write = ToolCallRecord::pre_execution("project_files", "write:foo.rs:v2", Some("foo.rs".into()), true);
        assert_eq!(guard.evaluate(&write), GuardVerdict::Allow);
        assert_eq!(guard.record_mutation_outcome(Some("foo.rs"), true, false), None);
        // A 4th edit after successes must also stay clean.
        let edit4 = ToolCallRecord::pre_execution("project_files", "replace:foo.rs:v3", Some("foo.rs".into()), true);
        assert_eq!(guard.evaluate(&edit4), GuardVerdict::Allow);
    }

    /// Sprint 4C-5 test 3: genuine consecutive FAILED mutations still warn on the 2nd
    /// and halt on the 3rd, now driven by post-execution outcome recording.
    #[test]
    fn test_genuine_failed_mutations_warn_then_trip() {
        let mut guard = AgentLoopGuard::new();
        // 1st failed mutation on foo.rs: recorded, no verdict yet.
        let edit1 = ToolCallRecord::pre_execution("project_files", "replace:foo.rs:attempt1", Some("foo.rs".into()), true);
        assert_eq!(guard.evaluate(&edit1), GuardVerdict::Allow);
        assert_eq!(guard.record_mutation_outcome(Some("foo.rs"), false, false), None);
        // 2nd failed mutation: WarnAndRedirect.
        let edit2 = ToolCallRecord::pre_execution("project_files", "replace:foo.rs:attempt2", Some("foo.rs".into()), true);
        assert_eq!(guard.evaluate(&edit2), GuardVerdict::Allow);
        match guard.record_mutation_outcome(Some("foo.rs"), false, false) {
            Some(GuardVerdict::WarnAndRedirect(_)) => {}
            _ => panic!("Expected WarnAndRedirect on 2nd consecutive failed mutation"),
        }
        // 3rd failed mutation: TripBreaker.
        let edit3 = ToolCallRecord::pre_execution("project_files", "replace:foo.rs:attempt3", Some("foo.rs".into()), true);
        assert_eq!(guard.evaluate(&edit3), GuardVerdict::Allow);
        match guard.record_mutation_outcome(Some("foo.rs"), false, false) {
            Some(GuardVerdict::TripBreaker(_)) => {}
            _ => panic!("Expected TripBreaker on 3rd consecutive failed mutation"),
        }
        // A no-op mutation also counts as a stagnant outcome.
        let mut guard2 = AgentLoopGuard::new();
        assert_eq!(guard2.record_mutation_outcome(Some("bar.rs"), true, true), None);
        match guard2.record_mutation_outcome(Some("bar.rs"), true, true) {
            Some(GuardVerdict::WarnAndRedirect(_)) => {}
            _ => panic!("Expected WarnAndRedirect on 2nd no-op mutation"),
        }
    }

    // ==========================================================================
    // Step 4.1a: Canonicalization tests
    // ==========================================================================

    #[test]
    fn test_canonicalize_strips_trailing_echo_markers() {
        let a = canonicalize_text("cargo test agent_guards 2>&1 | tail -n 15 END7");
        let b = canonicalize_text("cargo test agent_guards 2>&1 | tail -n 15 END8");
        assert_eq!(a, b);
        // Bracketed marker variant also stripped.
        let c = canonicalize_text("cargo build [END 12]");
        let d = canonicalize_text("cargo build");
        assert_eq!(c, d);
    }

    #[test]
    fn test_canonicalize_normalizes_slice_limits() {
        let a = canonicalize_text("head -n 15 file.rs | cut -c1-50");
        let b = canonicalize_text("head -n 12 file.rs | cut -c1-45");
        assert_eq!(a, b);
        assert!(a.contains("-n <N>"));
        assert!(a.contains("cut -c1-<N>"));
    }

    #[test]
    fn test_canonicalize_strips_whitespace_and_sorts_json_keys() {
        let a = canonicalize_tool_args(
            "project_files",
            &json!({"action": "read", "path": "foo.rs"}),
        );
        let b = canonicalize_tool_args(
            "project_files",
            &json!({"path": "foo.rs", "action": "read"}),
        );
        assert_eq!(a, b);
        // Whitespace-only differences collapse.
        assert_eq!(canonicalize_text("  a   b\t c \n"), "a b c");
    }

    #[test]
    fn test_jaccard_similarity_basics() {
        // |{cat,dog} ∩ {cat,bird}| / |{cat,dog} ∪ {cat,bird}| = 1/3
        assert!((jaccard_similarity("cat dog", "cat bird") - (1.0 / 3.0)).abs() < 1e-9);
        assert!((jaccard_similarity("a b c", "a b c") - 1.0).abs() < 1e-9);
        assert!((jaccard_similarity("a b", "a b c") - (2.0 / 3.0)).abs() < 1e-9);
        assert_eq!(jaccard_similarity("", ""), 1.0);
    }

    #[test]
    fn test_state_delta_fingerprint_key_is_stable() {
        let f1 = StateDeltaFingerprint::new(ToolClass::ProjectWrite, "foo.rs", "error: E0308 mismatched types", "delta:v1");
        let f2 = StateDeltaFingerprint::new(ToolClass::ProjectWrite, " foo.rs ", "  error: E0308   mismatched types ", "delta:v1");
        assert_eq!(f1.to_key(), f2.to_key());
        let f3 = StateDeltaFingerprint::new(ToolClass::ProjectWrite, "foo.rs", "error: different", "delta:v1");
        assert_ne!(f1.to_key(), f3.to_key());
    }

    // ==========================================================================
    // Step 4.1a: 4D zero-progress escalation tests (3 warn / 5 reset)
    // ==========================================================================

    /// Feed the same near-identical call through evaluate_4d repeatedly and
    /// collect verdicts. The ladder must stay silent below 3, warn+banning at 3,
    /// and trip (Strategy-Reset) at 5.
    #[test]
    fn test_4d_escalation_warn_at_3_reset_at_5() {
        let mut guard = AgentLoopGuard::new();
        let args = json!({"action": "read", "path": "foo.rs"});

        // Repeat 1: seeds the episode window, no verdict yet.
        assert!(guard.evaluate_4d("project_files", &args, Some("foo.rs"), None, None).is_none());
        // Repeats 2: no verdict yet.
        assert!(guard.evaluate_4d("project_files", &args, Some("foo.rs"), None, None).is_none());

        // Repeat 3: WarnAndRedirect + pattern banned.
        let (verdict3, signal3) = guard
            .evaluate_4d("project_files", &args, Some("foo.rs"), None, None)
            .expect("Expected a verdict on the 3rd zero-progress repeat");
        assert!(matches!(verdict3, GuardVerdict::WarnAndRedirect(_)));
        assert_eq!(signal3.repeat_count, 3);
        assert_eq!(signal3.reason, "pattern_banned");
        assert_eq!(signal3.banned_patterns.len(), 1);

        // Repeat 4: still warning (no new verdict type), repeat count grows.
        let (verdict4, signal4) = guard
            .evaluate_4d("project_files", &args, Some("foo.rs"), None, None)
            .expect("Expected a verdict on the 4th zero-progress repeat");
        assert!(matches!(verdict4, GuardVerdict::WarnAndRedirect(_)));
        assert_eq!(signal4.repeat_count, 4);

        // Repeat 5: TripBreaker requesting Strategy-Reset.
        let (verdict5, signal5) = guard
            .evaluate_4d("project_files", &args, Some("foo.rs"), None, None)
            .expect("Expected a verdict on the 5th zero-progress repeat");
        match verdict5 {
            GuardVerdict::TripBreaker(msg) => assert!(msg.contains("Strategy-Reset")),
            _ => panic!("Expected TripBreaker (Strategy-Reset) on the 5th zero-progress repeat"),
        }
        assert_eq!(signal5.repeat_count, 5);
        assert_eq!(signal5.reason, "strategy_reset");

        // Exposed accessors agree.
        assert_eq!(guard.zero_progress_count(), 5);
        assert_eq!(guard.banned_patterns().len(), 1);
    }

    #[test]
    fn test_4d_near_identical_calls_with_cosmetic_diffs_are_repeats() {
        let mut guard = AgentLoopGuard::new();
        // Same command with different echo counters and slice limits: Jaccard >= 0.85
        // after canonicalization, so all five count as one stuck episode.
        for marker in ["END7", "END8", "END9", "END10", "END11"] {
            let args = json!(format!("cargo test foo 2>&1 | tail -n 15 {} ", marker));
            let _ = guard.evaluate_4d("execute_command", &args, None, None, None);
        }
        assert_eq!(guard.zero_progress_count(), 5);
        assert!(!guard.banned_patterns().is_empty());
    }

    #[test]
    fn test_4d_genuinely_different_call_resets_episode() {
        let mut guard = AgentLoopGuard::new();
        let args_a = json!({"action": "read", "path": "foo.rs"});
        // Two repeats (below warn threshold).
        assert!(guard.evaluate_4d("project_files", &args_a, Some("foo.rs"), None, None).is_none());
        assert!(guard.evaluate_4d("project_files", &args_a, Some("foo.rs"), None, None).is_none());
        // A genuinely different call clears the episode and seeds a new one (count=1).
        let args_b = json!({"action": "write", "path": "bar.rs"});
        assert!(guard.evaluate_4d("project_files", &args_b, Some("bar.rs"), None, None).is_none());
        // Step 4.2b: After reset+reseed, count is 1 (new episode seeded), banned patterns cleared.
        assert_eq!(guard.zero_progress_count(), 1);
        assert!(guard.banned_patterns().is_empty());
    }

    #[test]
    fn test_4d_reset_stagnation_clears_zero_progress() {
        let mut guard = AgentLoopGuard::new();
        let args = json!({"action": "read", "path": "foo.rs"});
        for _ in 0..3 {
            let _ = guard.evaluate_4d("project_files", &args, Some("foo.rs"), None, None);
        }
        assert!(guard.zero_progress_count() >= 3);
        guard.reset_stagnation();
        assert_eq!(guard.zero_progress_count(), 0);
        assert!(guard.banned_patterns().is_empty());
    }

    // ==========================================================================
    // Step 4.2b: 4D guard false-positive & strategy-reset cap tests
    // ==========================================================================

    /// Step 4.2b: Distinct project_files line-range reads must NOT trip the 4D guard.
    #[test]
    fn test_4d_distinct_line_range_reads_do_not_collide() {
        let mut guard = AgentLoopGuard::new();
        // Reading different slices of the same file: these are progress, not a loop.
        let args_1 = json!({"action": "read", "path": "agent_executor.rs", "start_line": 100, "end_line": 200});
        let args_2 = json!({"action": "read", "path": "agent_executor.rs", "start_line": 201, "end_line": 300});
        let args_3 = json!({"action": "read", "path": "agent_executor.rs", "start_line": 301, "end_line": 400});
        // Each distinct range read should NOT escalate.
        assert!(guard.evaluate_4d("project_files", &args_1, Some("agent_executor.rs"), Some("file content A"), None).is_none());
        assert!(guard.evaluate_4d("project_files", &args_2, Some("agent_executor.rs"), Some("file content B"), None).is_none());
        assert!(guard.evaluate_4d("project_files", &args_3, Some("agent_executor.rs"), Some("file content C"), None).is_none());
        // The guard should not have accumulated a high repeat count.
        assert!(guard.zero_progress_count() <= 1);
    }

    /// Step 4.2b: Strategy-Reset resets the repeat streak and caps at 2 per turn.
    #[test]
    fn test_4d_strategy_reset_resets_streak_and_caps() {
        let mut guard = AgentLoopGuard::new();
        let args = json!({"action": "read", "path": "stuck.rs"});
        let obs = "same observation content";

        // Fire 5 repeats to trigger Strategy-Reset.
        for _ in 0..4 {
            let _ = guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None);
        }
        let (_verdict5, signal5) = guard
            .evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None)
            .expect("Expected Strategy-Reset on 5th repeat");
        assert_eq!(signal5.reason, "strategy_reset");
        assert!(!guard.strategy_reset_limit_reached());

        // Simulate executor resetting streak after pivot injection.
        guard.reset_after_strategy_pivot();
        assert_eq!(guard.zero_progress_count(), 0);

        // Fire another 5 repeats — second Strategy-Reset should fire.
        for _ in 0..4 {
            let _ = guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None);
        }
        let (_verdict6, signal6) = guard
            .evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None)
            .expect("Expected second Strategy-Reset");
        assert_eq!(signal6.reason, "strategy_reset");

        // Third reset attempt should hit the cap.
        guard.reset_after_strategy_pivot();
        for _ in 0..4 {
            let _ = guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None);
        }
        let (verdict7, _signal7) = guard
            .evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None)
            .expect("Expected cap-hit verdict");
        assert!(guard.strategy_reset_limit_reached());
        match verdict7 {
            GuardVerdict::TripBreaker(msg) => assert!(msg.contains("limit reached") || msg.contains("Halting")),
            _ => panic!("Expected TripBreaker on cap hit"),
        }
    }

    /// Step 4.2b: New observation content (different hash) counts as progress, not a loop.
    #[test]
    fn test_4d_new_observation_hash_is_progress() {
        let mut guard = AgentLoopGuard::new();
        let args = json!({"action": "read", "path": " evolving.rs"});
        // Same call but different observation content each time = progress.
        assert!(guard.evaluate_4d("project_files", &args, Some("evolving.rs"), Some("content v1"), None).is_none());
        assert!(guard.evaluate_4d("project_files", &args, Some("evolving.rs"), Some("content v2"), None).is_none());
        assert!(guard.evaluate_4d("project_files", &args, Some("evolving.rs"), Some("content v3"), None).is_none());
        // Should NOT escalate because observations are genuinely different.
        assert!(guard.zero_progress_count() <= 1);
    }

    /// Step 4.2b: canonicalize_tool_args preserves line-range keys for project_files.
    #[test]
    fn test_canonicalize_preserves_line_range_for_project_files() {
        let args_a = json!({"action": "read", "path": "foo.rs", "start_line": 10, "end_line": 50});
        let args_b = json!({"action": "read", "path": "foo.rs", "start_line": 51, "end_line": 100});
        let canon_a = canonicalize_tool_args("project_files", &args_a);
        let canon_b = canonicalize_tool_args("project_files", &args_b);
        assert_ne!(canon_a, canon_b, "Different line ranges must produce different canonical forms");
        // Same range should produce identical canonical form.
        let canon_a2 = canonicalize_tool_args("project_files", &args_a);
        assert_eq!(canon_a, canon_a2);
    }

    /// Step 4.2c-1: Distinct project_files search queries do NOT trigger evaluate_4d.
    #[test]
    fn test_4d_distinct_search_queries_no_false_positive() {
        let mut guard = AgentLoopGuard::new();
        let args1 = json!({"action": "search", "path": "src/", "query": "fn main"});
        let args2 = json!({"action": "search", "path": "src/", "query": "struct Foo"});
        let args3 = json!({"action": "search", "path": "src/", "query": "impl Bar"});
        
        // Each distinct search query should be treated as progress.
        assert!(guard.evaluate_4d("project_files", &args1, Some("src/"), Some("result1"), None).is_none());
        assert!(guard.evaluate_4d("project_files", &args2, Some("src/"), Some("result2"), None).is_none());
        assert!(guard.evaluate_4d("project_files", &args3, Some("src/"), Some("result3"), None).is_none());
        
        // Should NOT escalate because queries are genuinely different.
        assert!(guard.zero_progress_count() <= 1);
    }

    /// Step 4.2c-1: Distinct replace payloads do NOT trigger evaluate_4d.
    #[test]
    fn test_4d_distinct_replace_payloads_no_false_positive() {
        let mut guard = AgentLoopGuard::new();
        let args1 = json!({"action": "replace", "path": "foo.rs", "old_text": "fn old()", "new_text": "fn new()"});
        let args2 = json!({"action": "replace", "path": "foo.rs", "old_text": "struct Old", "new_text": "struct New"});
        
        // Each distinct replace should be treated as progress.
        assert!(guard.evaluate_4d("project_files", &args1, Some("foo.rs"), Some("ok1"), None).is_none());
        assert!(guard.evaluate_4d("project_files", &args2, Some("foo.rs"), Some("ok2"), None).is_none());
        
        // Should NOT escalate because payloads are genuinely different.
        assert!(guard.zero_progress_count() <= 1);
    }

    /// Step 4.2c-1: Exact repeated project_files call returning exact same obs_hash DOES escalate.
    #[test]
    fn test_4d_exact_repeat_with_same_obs_escalates() {
        let mut guard = AgentLoopGuard::new();
        let args = json!({"action": "read", "path": "stuck.rs"});
        let obs = "same content every time";
        
        // First call seeds the window (repeat #1).
        assert!(guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None).is_none());
        assert_eq!(guard.zero_progress_count(), 1);
        
        // Repeat 2: no escalation yet.
        assert!(guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None).is_none());
        assert_eq!(guard.zero_progress_count(), 2);
        
        // Repeat 3 should trigger WarnAndRedirect.
        let (_verdict3, signal3) = guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None)
            .expect("Expected warn at repeat 3");
        assert_eq!(signal3.repeat_count, 3);
        
        // Repeat 4: should also trigger WarnAndRedirect (pattern is banned).
        let (_verdict4, signal4) = guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None)
            .expect("Expected warn at repeat 4");
        assert_eq!(signal4.repeat_count, 4);
        
        // Repeat 5 should trigger Strategy-Reset.
        let (verdict5, signal5) = guard.evaluate_4d("project_files", &args, Some("stuck.rs"), Some(obs), None)
            .expect("Expected escalation at repeat 5");
        assert_eq!(signal5.repeat_count, 5);
        assert_eq!(signal5.reason, "strategy_reset");
        match verdict5 {
            GuardVerdict::TripBreaker(msg) => assert!(msg.contains("Strategy-Reset required")),
            _ => panic!("Expected TripBreaker"),
        }
    }

    /// Step 4.2c-1: canonicalize_tool_args inserts stable_hash for large mutation payloads.
    #[test]
    fn test_canonicalize_inserts_stable_hash_for_mutation_payloads() {
        let args = json!({
            "action": "write",
            "path": "foo.rs",
            "content": "fn main() { println!(\"hello\"); }"
        });
        let canon = canonicalize_tool_args("project_files", &args);
        
        // Should contain content_hash, not the full content.
        assert!(canon.contains("content_hash"), "Canonical form must include content_hash");
        assert!(!canon.contains("println!"), "Canonical form must NOT include full content");
    }

    /// Step 4.2c-3a: Cumulative 4D warning cap — halts at 4 warnings even when unrelated
    /// tool calls keep resetting the consecutive streak.
    #[test]
    fn test_4d_cumulative_warning_cap_halts_despite_streak_resets() {
        let mut guard = AgentLoopGuard::new();
        let stuck_args = json!({"action": "read", "path": "stuck.rs"});
        let obs = "same content every time";

        // Repeats 1-2 seed and escalate silently; repeat 3 emits the first cumulative warning.
        assert!(guard.evaluate_4d("project_files", &stuck_args, Some("stuck.rs"), Some(obs), None).is_none(), "Repeat 1 seeds the window");
        assert!(guard.evaluate_4d("project_files", &stuck_args, Some("stuck.rs"), Some(obs), None).is_none(), "Repeat 2 does not warn yet");
        let r3 = guard.evaluate_4d("project_files", &stuck_args, Some("stuck.rs"), Some(obs), None)
            .expect("Repeat 3 must warn");
        match r3.0 { GuardVerdict::WarnAndRedirect(_) => {}, _ => panic!("Expected warn at repeat 3") }
        assert_eq!(guard.total_4d_warnings(), 1);

        // An unrelated call with NEW observation content resets the consecutive streak,
        // but the cumulative counter must survive.
        let other_args = json!({"action": "read", "path": "other.rs"});
        guard.evaluate_4d("project_files", &other_args, Some("other.rs"), Some("fresh content"), None);
        assert_eq!(guard.zero_progress_count(), 1, "Streak must be reset by the unrelated call");
        assert_eq!(guard.total_4d_warnings(), 1, "Cumulative warnings must NOT reset on interleave");

        // Back to the stuck pattern after ONE interleave: the banned canonical AND its obs
        // hash are restored, so the streak resumes at repeat 3. The returning-banned branch
        // fires immediately on this call (repeat_count < WARN_AT_REPEATS guard passes), so
        // the second cumulative warning is emitted right here — no extra round-trip needed.
        let r5 = guard.evaluate_4d("project_files", &stuck_args, Some("stuck.rs"), Some(obs), None)
            .expect("Second cumulative warning after one interleave");
        match r5.0 { GuardVerdict::WarnAndRedirect(_) => {}, _ => panic!("Expected warn after interleave") }
        assert_eq!(guard.total_4d_warnings(), 2);

        // Two more unrelated resets interleaved, then warnings 3 and 4 -> cap trips.
        guard.evaluate_4d("project_files", &other_args, Some("other.rs"), Some("fresh content 2"), None);
        let r6 = guard.evaluate_4d("project_files", &stuck_args, Some("stuck.rs"), Some(obs), None)
            .expect("Third cumulative warning");
        match r6.0 { GuardVerdict::WarnAndRedirect(_) => {}, _ => panic!("Expected warn") }
        assert_eq!(guard.total_4d_warnings(), 3);

        guard.evaluate_4d("project_files", &other_args, Some("other.rs"), Some("fresh content 3"), None);
        let r7 = guard.evaluate_4d("project_files", &stuck_args, Some("stuck.rs"), Some(obs), None)
            .expect("Fourth cumulative warning must trip the breaker");
        match r7.0 {
            GuardVerdict::TripBreaker(msg) => {
                assert!(msg.contains("4 cumulative zero-progress warnings"), "Trip message must name the cap: {msg}");
            }
            _ => panic!("Expected TripBreaker at the 4th cumulative warning"),
        }
        assert_eq!(guard.total_4d_warnings(), 4);
    }

    #[test]
    fn split_file_tools_mutation_and_canonicalization() {
        assert!(!is_mutation_tool_call("read_file", &json!({"path": "a.rs"})));
        assert!(!is_mutation_tool_call("search_files", &json!({"query": "foo"})));
        assert!(!is_mutation_tool_call("list_files", &json!({})));
        assert!(is_mutation_tool_call("write_file", &json!({"path": "a.rs", "content": "x"})));
        assert!(is_mutation_tool_call("edit_file", &json!({"path": "a.rs", "old_text": "x", "new_text": "y"})));

        let r1 = canonicalize_tool_args("read_file", &json!({"path": "a.rs", "start_line": 1, "end_line": 80}));
        let r2 = canonicalize_tool_args("read_file", &json!({"path": "a.rs", "start_line": 81, "end_line": 160}));
        assert_ne!(r1, r2);
        let s1 = canonicalize_tool_args("search_files", &json!({"query": "ProjectDef"}));
        let s2 = canonicalize_tool_args("search_files", &json!({"query": "UserTurnPayload"}));
        assert_ne!(s1, s2);
    }
}

#[cfg(test)]
mod pc2_search_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn split_file_tools_classify_as_project_read_and_write() {
        assert_eq!(ToolClass::classify("read_file", &json!({"path": "a.rs"})), ToolClass::ProjectRead);
        assert_eq!(ToolClass::classify("search_files", &json!({"query": "foo"})), ToolClass::ProjectRead);
        assert_eq!(ToolClass::classify("list_files", &json!({"path": "."})), ToolClass::ProjectRead);
        assert_eq!(ToolClass::classify("write_file", &json!({"path": "a.rs"})), ToolClass::ProjectWrite);
        assert_eq!(ToolClass::classify("edit_file", &json!({"path": "a.rs"})), ToolClass::ProjectWrite);
    }

    #[test]
    fn distinct_search_files_queries_with_empty_output_do_not_trip_4d() {
        let mut guard = AgentLoopGuard::new();
        let queries = [
            "fn read_file_tool",
            "fn write_file_tool",
            "fn edit_file_tool",
            "fn search_files_tool",
            "fn list_files_tool",
        ];
        let empty_obs = r#"{"matches":[]}"#;
        for q in queries {
            let args = json!({"query": q});
            assert!(
                guard.evaluate_4d("search_files", &args, None, Some(empty_obs), None).is_none(),
                "distinct search_files query '{q}' must not trip 4D guard"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// PC-W1B: Per-tool failure cap & read-only inspection budget helpers.
// Self-contained; intentionally NOT wired into agent_executor.rs yet (Round 2).
// ---------------------------------------------------------------------------

/// Default number of consecutive failures/empty-results tolerated per tool
/// before the failure budget trips and demands a pivot.
#[allow(dead_code)]
pub const DEFAULT_TOOL_FAILURE_CAP: usize = 3;

/// Default cap on read-only inspection calls (reads/lists/searches) before the
/// agent should synthesize from what it already knows instead of inspecting more.
#[allow(dead_code)]
pub const DEFAULT_READONLY_INSPECTION_CAP: usize = 24;

/// Tracks consecutive failures/empty-results per tool NAME, independent of the
/// arguments used. Retrying the same tool with slightly varying arguments still
/// counts against the same key, so argument churn cannot reset the counter.
///
/// Keys should be the inner tool name when relevant (e.g.
/// `"execute_editor_script"`, `"get_running_scene_screenshot"`), or the outer
/// tool name otherwise (e.g. `"read_file"`). A successful call resets that
/// tool's strike counter to zero.
#[allow(dead_code)]
#[derive(Debug, Clone, Default)]
pub struct ToolFailureBudget {
    strikes: HashMap<String, usize>,
    cap: usize,
}

#[allow(dead_code)]
impl ToolFailureBudget {
    /// Create a budget with the default cap ([`DEFAULT_TOOL_FAILURE_CAP`]).
    pub fn new() -> Self {
        Self {
            strikes: HashMap::new(),
            cap: DEFAULT_TOOL_FAILURE_CAP,
        }
    }

    /// Create a budget with an explicit cap (useful for tests/tuning).
    pub fn with_cap(cap: usize) -> Self {
        Self {
            strikes: HashMap::new(),
            cap,
        }
    }

    /// Current consecutive-failure count for `tool` (0 if unseen).
    pub fn strikes(&self, tool: &str) -> usize {
        self.strikes.get(tool).copied().unwrap_or(0)
    }

    /// Record a failure/empty-result for `tool`. Returns `Some(pivot directive)`
    /// once the strike count reaches the cap; `None` while still under it.
    /// The counter keeps incrementing beyond the cap so repeated calls keep
    /// returning the directive.
    pub fn record_failure(&mut self, tool: &str) -> Option<String> {
        let count = self.strikes.entry(tool.to_string()).or_insert(0);
        *count += 1;
        if *count >= self.cap {
            Some(format!(
                "Tool '{tool}' failed {} times with varying arguments; stop retrying it and fall back to static/CLI verification.",
                *count
            ))
        } else {
            None
        }
    }

    /// Record a success for `tool`, resetting its strike counter to zero.
    pub fn record_success(&mut self, tool: &str) {
        self.strikes.insert(tool.to_string(), 0);
    }
}

/// Read-only inspection budget check. Returns `None` while `read_only_calls` is
/// below `max_calls`, and a `Some(nudge)` early-synthesis directive at or above
/// the cap. Pure function; the caller maintains the running count.
#[allow(dead_code)]
pub fn check_readonly_inspection_budget(read_only_calls: usize, max_calls: usize) -> Option<String> {
    if read_only_calls >= max_calls {
        Some(format!(
            "Read-only inspection budget reached ({read_only_calls}/{max_calls} calls); stop inspecting and synthesize an answer from the observations gathered so far."
        ))
    } else {
        None
    }
}

#[cfg(test)]
mod pcw1b_budget_tests {
    use super::*;

    #[test]
    fn varying_arg_retries_trip_cap_on_third_strike() {
        let mut budget = ToolFailureBudget::new();
        // Same tool name, varying arguments each time: still one strike key.
        assert!(budget.record_failure("execute_editor_script").is_none());
        assert!(budget.record_failure("execute_editor_script").is_none());
        let directive = budget
            .record_failure("execute_editor_script")
            .expect("Third failure must trip the per-tool cap");
        assert!(
            directive.contains("Tool 'execute_editor_script' failed 3 times"),
            "Directive must name the tool and strike count: {directive}"
        );
        assert!(directive.contains("stop retrying"));
        assert_eq!(budget.strikes("execute_editor_script"), 3);
    }

    #[test]
    fn success_resets_tool_strike_counter() {
        let mut budget = ToolFailureBudget::new();
        assert!(budget.record_failure("get_running_scene_screenshot").is_none());
        assert!(budget.record_failure("get_running_scene_screenshot").is_none());
        budget.record_success("get_running_scene_screenshot");
        assert_eq!(budget.strikes("get_running_scene_screenshot"), 0);
        // After reset, two more failures must NOT trip the cap again.
        assert!(budget.record_failure("get_running_scene_screenshot").is_none());
        assert!(budget.record_failure("get_running_scene_screenshot").is_none());
    }

    #[test]
    fn failure_budget_tracks_tools_independently() {
        let mut budget = ToolFailureBudget::new();
        assert!(budget.record_failure("execute_editor_script").is_none());
        assert!(budget.record_failure("read_file").is_none());
        assert!(budget.record_failure("execute_editor_script").is_none());
        assert!(budget.record_failure("read_file").is_none());
        assert!(budget.record_failure("execute_editor_script").is_some());
        // read_file has now also accumulated 3 strikes, so it trips too.
        assert!(budget.record_failure("read_file").is_some());
    }

    #[test]
    fn readonly_budget_none_below_cap_and_nudge_at_cap() {
        assert!(check_readonly_inspection_budget(0, DEFAULT_READONLY_INSPECTION_CAP).is_none());
        assert!(check_readonly_inspection_budget(23, DEFAULT_READONLY_INSPECTION_CAP).is_none());
        let nudge = check_readonly_inspection_budget(24, DEFAULT_READONLY_INSPECTION_CAP)
            .expect("At cap must return a nudge");
        assert!(nudge.contains("24/24"));
        assert!(check_readonly_inspection_budget(30, DEFAULT_READONLY_INSPECTION_CAP).is_some());
    }

    // ---- PC-W1E: mutation entry + shell-probe & trace helpers ----

    #[test]
    fn pc_w1e_append_write_and_edit_are_mutations() {
        assert!(is_mutation_tool_call("project_files", &json!({"action": "append"})));
        assert!(is_mutation_tool_call("write_file", &json!({"path": "a.txt", "content": "x"})));
        assert!(is_mutation_tool_call("edit_file", &json!({"path": "a.txt"})));
        // Non-mutation actions stay read-only.
        assert!(!is_mutation_tool_call("project_files", &json!({"action": "read"})));
        assert!(!is_mutation_tool_call("project_files", &json!({"action": "list"})));
    }

    #[test]
    fn pc_w1e_strip_shell_boilerplate_macos_chain() {
        assert_eq!(
            strip_shell_boilerplate_prefix("export PATH=\"/opt/homebrew/bin:$PATH\" && cd /repo && tail -n 60 foo"),
            "tail -n 60 foo"
        );
    }

    #[test]
    fn pc_w1e_strip_shell_boilerplate_windows_chain() {
        assert_eq!(
            strip_shell_boilerplate_prefix("Set-Location D:\\repo; Select-String -Pattern foo bar.txt"),
            "Select-String -Pattern foo bar.txt"
        );
    }

    #[test]
    fn pc_w1e_readonly_shell_command_positive_cases() {
        assert!(is_readonly_shell_command("grep -n foo src/main.rs"));
        assert!(is_readonly_shell_command("rg foo"));
        assert!(is_readonly_shell_command("sed -n '1,20p' file.rs"));
        assert!(is_readonly_shell_command("head -n 5 a.txt"));
        assert!(is_readonly_shell_command("tail -n 60 log.txt"));
        assert!(is_readonly_shell_command("wc -l a.txt"));
        assert!(is_readonly_shell_command("cat a.txt"));
        assert!(is_readonly_shell_command("ls"));
        assert!(is_readonly_shell_command("find . -name '*.rs'"));
        assert!(is_readonly_shell_command("git status"));
        assert!(is_readonly_shell_command("git diff"));
        assert!(is_readonly_shell_command("git log -n 3 --oneline"));
        assert!(is_readonly_shell_command("Select-String -Pattern foo bar.txt"));
        assert!(is_readonly_shell_command("Get-Content a.txt"));
        assert!(is_readonly_shell_command("Test-Path a.txt"));
        assert!(is_readonly_shell_command("Get-ChildItem"));
        // Boilerplate-wrapped probes still classify as read-only.
        assert!(is_readonly_shell_command("export PATH=\"/opt/homebrew/bin:$PATH\" && cd /repo && tail -n 60 foo"));
        assert!(is_readonly_shell_command("Set-Location D:\\repo; Select-String -Pattern foo bar.txt"));
    }

    #[test]
    fn pc_w1e_readonly_shell_command_negative_cases() {
        assert!(!is_readonly_shell_command("cargo test"));
        assert!(!is_readonly_shell_command("cargo check"));
        assert!(!is_readonly_shell_command("npm run build"));
        assert!(!is_readonly_shell_command("node script.js"));
        assert!(!is_readonly_shell_command("git add ."));
        assert!(!is_readonly_shell_command("git commit -m msg"));
        assert!(!is_readonly_shell_command("git push origin main"));
        assert!(!is_readonly_shell_command("git checkout pc/wave1-stability"));
        assert!(!is_readonly_shell_command("git merge feature"));
        assert!(!is_readonly_shell_command("rm -rf build"));
        assert!(!is_readonly_shell_command("mv a.txt b.txt"));
        assert!(!is_readonly_shell_command("cp a.txt b.txt"));
        assert!(!is_readonly_shell_command("python script.py"));
        assert!(!is_readonly_shell_command("sed -i 's/a/b/' file.txt"));
        assert!(!is_readonly_shell_command("echo hi > out.txt"));
        assert!(!is_readonly_shell_command("echo hi >> out.txt"));
        assert!(!is_readonly_shell_command("Set-Content a.txt 'x'"));
        assert!(!is_readonly_shell_command("Out-File a.txt"));
        assert!(!is_readonly_shell_command(""));
    }
}
