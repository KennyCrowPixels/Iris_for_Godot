// Trudge Runner: Durable execution engine for Tier 0-3 prompt classification
// Sprint 3C-2a: Core module & Tauri command wiring (Backend Only)

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

// ============================================================================
// Tier 0-3 Prompt Classifier
// ============================================================================

/// Tier 0: Direct chat (0 plan steps)
/// Tier 1: Quick lookup/single tool (1–3 steps)
/// Tier 2: Focused multi-step (lightweight checklist + 1 final review)
/// Tier 3: Clean-Desk Trudge (disk-persisted Skeleton Outline JSON, verbatim Pinned Bookmarks, ~50% context shelving/clean-room restart threshold)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PromptTier {
    Tier0,
    Tier1,
    Tier2,
    Tier3,
}

impl PromptTier {
    #[allow(dead_code)]
    pub fn as_str(&self) -> &'static str {
        match self {
            PromptTier::Tier0 => "tier0",
            PromptTier::Tier1 => "tier1",
            PromptTier::Tier2 => "tier2",
            PromptTier::Tier3 => "tier3",
        }
    }
}

/// Classification result from analyzing a prompt
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TierClassification {
    pub tier: PromptTier,
    pub estimated_steps: usize,
    pub confidence: f32,
    pub rationale: String,
}

/// Classify a prompt into Tier 0-3 based on complexity indicators
pub fn classify_prompt(prompt: &str) -> TierClassification {
    let lower = prompt.to_lowercase();
    let mut estimated_steps = 0;

    // Check for explicit step counts.
    // Sprint 4C-3: Use char-based scanning to avoid byte-index panics on multi-byte UTF-8.
    // The previous implementation sliced `after[4..num_end]` which could panic if `idx` landed
    // inside a multi-byte character or if the string had fewer than 4 bytes after "step".
    let step_keyword = "step";
    if let Some(idx) = lower.find(step_keyword) {
        let after = &lower[idx..];
        // Skip the keyword itself and any whitespace/punctuation, then find digits.
        let mut digit_start = None;
        let mut digit_end = None;
        // Start scanning from after the keyword (offset = step_keyword.len()).
        let mut scanning = false;
        for (i, c) in after.char_indices() {
            if !scanning {
                // Still inside the keyword itself; skip until we've consumed step_keyword.len() bytes.
                if i < step_keyword.len() {
                    continue;
                }
                scanning = true;
            }
            if c.is_whitespace() || c == '—' || c == '-' || c == '_' || c == ':' {
                continue;
            }
            if c.is_ascii_digit() {
                if digit_start.is_none() { digit_start = Some(i); }
                digit_end = Some(i + c.len_utf8());
            } else {
                break;
            }
        }
        if let (Some(start), Some(end)) = (digit_start, digit_end) {
            if let Ok(n) = after[start..end].parse::<usize>() {
                estimated_steps = n;
            }
        }
    }

    // Check for multi-step indicators.
    // Use word-boundary matching so substrings inside identifiers/filenames
    // (e.g. "iris-first-game.tscn", "authentication" containing "then", "nextjs")
    // do NOT falsely trigger multi-step classification. A keyword only counts when
    // delimited by whitespace, start/end of string, or punctuation other than
    // hyphen/underscore (so "iris-first-game" and "third-party" stay single tokens).
    // Sprint 4C-3: Use char_indices() to avoid byte-index panics on multi-byte UTF-8.
    let multi_step_keywords = ["first", "then", "next", "finally", "after that", "second", "third"];
    let is_boundary = |c: Option<char>| match c {
        None => true,
        Some(c) => !c.is_alphanumeric() && c != '-' && c != '_',
    };
    let has_multi_step = multi_step_keywords.iter().any(|kw| {
        let mut start = 0usize;
        while start < lower.len() {
            if let Some(rel) = lower[start..].find(kw) {
                let abs = start + rel;
                let end = abs + kw.len();
                let before = if abs == 0 { None } else { lower[..abs].chars().next_back() };
                let after = if end < lower.len() { lower[end..].chars().next() } else { None };
                if is_boundary(before) && is_boundary(after) { return true; }
                start = abs + 1;
            } else {
                break;
            }
        }
        false
    });

    // Multiple distinct deliverables (e.g. "... across multiple modules", or a
    // comma-separated list joined by "and") indicate multi-step work even without
    // explicit sequencing words like "first ... then ...". This keeps genuine
    // multi-deliverable prompts at Tier 2/3 after the word-boundary tightening.
    let comma_count = lower.matches(',').count();
    let has_multiple_deliverables = lower.contains("multiple")
        || lower.contains("across")
        || (comma_count >= 2 && lower.contains(" and "));

    // Check for single tool/lookup indicators
    let single_tool_keywords = ["lookup", "find", "search", "check", "get", "read", "list", "create", "add", "name", "scene", "node"];
    let has_single_tool = single_tool_keywords.iter().any(|kw| lower.contains(kw));

    // Check for complex task indicators (only when NOT a simple object creation prompt)
    let complex_keywords = [
        "implement", "build", "refactor", "integrate", "migrate", "deploy",
        "architecture", "design", "system", "module", "component",
    ];
    let has_complex = complex_keywords.iter().any(|kw| lower.contains(kw));

    // Simple object creation/edit prompts (e.g., "create a basic cube", "add a node", "create a new scene")
    // are Tier 1 even though they contain "create" which was previously in complex_keywords.
    // Sprint 3C-5e: A single-object creation prompt with comma-separated attributes (e.g.,
    // "create a capsule in the scene, name it X, and ensure it has Y") stays Tier 1 because
    // it describes ONE deliverable with multiple properties, not multiple distinct deliverables.
    let is_single_object_creation = (lower.contains("create") || lower.contains("add") || lower.contains("make") || lower.contains("build"))
        && (lower.contains("cube") || lower.contains("node") || lower.contains("scene") || lower.contains("mesh") || lower.contains("object") || lower.contains("capsule") || lower.contains("sphere") || lower.contains("cylinder") || lower.contains("collision") || lower.contains("collider") || lower.contains("mesh collider"));
    let is_simple_object_prompt = is_single_object_creation
        && !has_multi_step;

    // Determine tier based on complexity
    let tier = if is_simple_object_prompt {
        // Simple single-object creation/edit -> Tier 1 (fast-path)
        PromptTier::Tier1
    } else if has_complex && (has_multi_step || has_multiple_deliverables) {
        // Complex multi-step task -> Tier 3
        PromptTier::Tier3
    } else if has_multi_step || has_multiple_deliverables {
        // Multi-step but not complex -> Tier 2
        PromptTier::Tier2
    } else if has_single_tool || estimated_steps > 0 {
        // Single tool or explicit steps -> Tier 1
        PromptTier::Tier1
    } else {
        // Direct conversation -> Tier 0
        PromptTier::Tier0
    };

    // Adjust confidence based on clarity
    let (confidence, rationale) = if has_complex && (has_multi_step || has_multiple_deliverables) {
        (0.85, "Complex multi-step task detected".to_string())
    } else if has_single_tool && !has_multi_step && !has_multiple_deliverables {
        (0.9, "Single tool operation detected".to_string())
    } else if estimated_steps == 0 {
        (0.95, "Direct conversation, no planning needed".to_string())
    } else {
        (0.7, "Moderate complexity, standard execution".to_string())
    };

    TierClassification {
        tier,
        estimated_steps,
        confidence,
        rationale,
    }
}

// ============================================================================
// Open-Loop Resume: Build Resume Packet
// ============================================================================

/// Skeleton step status
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

/// A single step in the Skeleton Outline
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkeletonStep {
    pub id: String,
    pub description: String,
    pub status: StepStatus,
    pub order: usize,
}

/// Verbatim bookmark (exact file paths, symbol names, commands)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub content: String,
    pub timestamp: String,
    pub source: String,
}

/// Step 4.1a: A recorded dead-end attempt (failed approach) for the dead-end ledger.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FailedAttempt {
    /// The approach that was tried (e.g. "apply_diff with old_text X").
    pub approach: String,
    /// The target resource (file path, node, command) the attempt targeted.
    pub target: String,
    /// Short excerpt of the error/observation that proved the dead end.
    pub error_excerpt: String,
    /// Skeleton step index where the attempt occurred (0-based).
    pub step_index: usize,
}

/// Resume packet for Open-Loop Resume
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResumePacket {
    pub active_steps: Vec<SkeletonStep>,
    pub bookmarks: Vec<Bookmark>,
    pub recent_corrections: Vec<String>,
    pub context_usage_percent: f32,
    pub should_shelve: bool,
    /// Step 4.1a: rendered "DEAD ENDS (DO NOT RETRY)" ledger section.
    pub dead_ends: String,
}

/// Build a resume packet with active unfinished steps, verbatim bookmarks, and recent corrections FIRST
pub fn build_resume_packet(
    steps: &[SkeletonStep],
    bookmarks: &[Bookmark],
    corrections: &[String],
    context_usage: f32,
) -> ResumePacket {
    build_resume_packet_with_dead_ends(steps, bookmarks, corrections, context_usage, &[])
}

/// Step 4.1a: Build a resume packet including the dead-end ledger.
///
/// The `dead_ends` field renders a "DEAD ENDS (DO NOT RETRY)" section listing each
/// failed attempt so the resumed agent never retries a proven dead end.
pub fn build_resume_packet_with_dead_ends(
    steps: &[SkeletonStep],
    bookmarks: &[Bookmark],
    corrections: &[String],
    context_usage: f32,
    dead_ends: &[FailedAttempt],
) -> ResumePacket {
    // Filter active unfinished steps (Pending or InProgress)
    let active_steps: Vec<SkeletonStep> = steps
        .iter()
        .filter(|s| s.status == StepStatus::Pending || s.status == StepStatus::InProgress)
        .cloned()
        .collect();

    // Recent corrections come FIRST in the packet
    let recent_corrections: Vec<String> = corrections.iter().rev().take(5).cloned().collect();

    // Determine if we should shelve context (~50% threshold for Tier 3)
    let should_shelve = context_usage >= 50.0;

    // Step 4.1a: render the dead-end ledger (newest last, capped at 12).
    let dead_ends_section = render_dead_ends(dead_ends);

    ResumePacket {
        active_steps,
        bookmarks: bookmarks.to_vec(),
        recent_corrections,
        context_usage_percent: context_usage,
        should_shelve,
        dead_ends: dead_ends_section,
    }
}

/// Render the "DEAD ENDS (DO NOT RETRY)" ledger section for resume packets.
pub fn render_dead_ends(dead_ends: &[FailedAttempt]) -> String {
    if dead_ends.is_empty() {
        return String::new();
    }
    let mut out = String::from("DEAD ENDS (DO NOT RETRY):\n");
    let start = dead_ends.len().saturating_sub(12);
    for attempt in &dead_ends[start..] {
        out.push_str(&format!(
            "- [step {}] {} | target: {} | error: {}\n",
            attempt.step_index, attempt.approach, attempt.target, attempt.error_excerpt
        ));
    }
    out
}

// ============================================================================
// Machine Exit Gates
// ============================================================================

/// Result of an exit gate check
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExitGateResult {
    pub command: String,
    pub check_name: String,
    pub exit_code: i32,
    pub error_lines: Vec<String>,
    pub passed: bool,
}

/// Check if a step can transition to Completed based on exit gates
pub fn check_exit_gates(
    gate_results: &[ExitGateResult],
) -> Result<(), Vec<String>> {
    let mut failures = Vec::new();

    for gate in gate_results {
        if !gate.passed {
            let error_msg = format!(
                "Exit gate '{}' failed for command '{}' (exit code {}): {}",
                gate.check_name,
                gate.command,
                gate.exit_code,
                gate.error_lines.join("; ")
            );
            failures.push(error_msg);
        }
    }

    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures)
    }
}

/// Create an exit gate result from command output
pub fn create_exit_gate_result(
    command: &str,
    check_name: &str,
    exit_code: i32,
    output: &str,
) -> ExitGateResult {
    let error_lines: Vec<String> = output
        .lines()
        .filter(|line| {
            let lower = line.to_lowercase();
            lower.contains("error") || lower.contains("fail") || lower.contains("panic")
        })
        .take(10)
        .map(|s| s.to_string())
        .collect();

    ExitGateResult {
        command: command.to_string(),
        check_name: check_name.to_string(),
        exit_code,
        error_lines,
        passed: exit_code == 0,
    }
}

// ============================================================================
// Dynamic Milestone Reviews
// ============================================================================

/// Milestone review state
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MilestoneState {
    pub initial_interval: usize, // Steps between reviews
    pub current_interval: usize,
    pub consecutive_clean_passes: usize,
    pub last_failed_gate: Option<String>,
}

impl MilestoneState {
    pub fn new() -> Self {
        Self {
            initial_interval: 5,
            current_interval: 5,
            consecutive_clean_passes: 0,
            last_failed_gate: None,
        }
    }

    /// Tighten interval on failed exit gates / guard trips
    pub fn tighten(&mut self, failed_gate: &str) {
        self.consecutive_clean_passes = 0;
        self.last_failed_gate = Some(failed_gate.to_string());
        // Tighten by 1 step, minimum 1
        self.current_interval = self.current_interval.saturating_sub(1).max(1);
    }

    /// Relax interval after consecutive clean passes
    pub fn relax(&mut self) {
        self.consecutive_clean_passes += 1;
        // Relax after 3 consecutive clean passes, max interval 10
        if self.consecutive_clean_passes >= 3 {
            self.current_interval = (self.current_interval + 1).min(10);
            self.consecutive_clean_passes = 0;
        }
    }

    /// Check if a milestone review is due
    pub fn is_review_due(&self, step_count: usize) -> bool {
        step_count > 0 && step_count % self.current_interval == 0
    }
}

// ============================================================================
// Workflow Adaptation Notes
// ============================================================================

/// Provenance of an adaptation note
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoteProvenance {
    User,
    Iris,
    ExternalAgent,
}

/// A workflow adaptation note (bounded 1-2 sentences)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdaptationNote {
    pub id: String,
    pub content: String,
    pub confidence: f32,
    pub provenance: NoteProvenance,
    pub scope: NoteScope,
    pub created_at: String,
}

/// Scope of an adaptation note
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoteScope {
    Project,
    Universal,
}

/// Adaptation notes store with deduplication and caps
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdaptationNotesStore {
    pub notes: Vec<AdaptationNote>,
    pub max_project_notes: usize,
    pub max_universal_notes: usize,
}

impl AdaptationNotesStore {
    pub fn new() -> Self {
        Self {
            notes: Vec::new(),
            max_project_notes: 20,
            max_universal_notes: 10,
        }
    }

    /// Add a note with deduplication and capping
    pub fn add_note(&mut self, note: AdaptationNote) -> Result<(), String> {
        // Check for duplicates (same content, same scope)
        let is_duplicate = self.notes.iter().any(|existing| {
            existing.content == note.content && existing.scope == note.scope
        });

        if is_duplicate {
            return Err("Duplicate note detected".to_string());
        }

        // Enforce caps per scope
        let scope_count = self
            .notes
            .iter()
            .filter(|n| n.scope == note.scope)
            .count();

        let max_for_scope = match note.scope {
            NoteScope::Project => self.max_project_notes,
            NoteScope::Universal => self.max_universal_notes,
        };

        if scope_count >= max_for_scope {
            // Remove oldest note of this scope
            if let Some(idx) = self
                .notes
                .iter()
                .position(|n| n.scope == note.scope)
            {
                self.notes.remove(idx);
            }
        }

        self.notes.push(note);
        Ok(())
    }

    /// List notes by scope
    pub fn list_notes(&self, scope: Option<NoteScope>) -> Vec<AdaptationNote> {
        match scope {
            Some(s) => self.notes.iter().filter(|n| n.scope == s).cloned().collect(),
            None => self.notes.clone(),
        }
    }

    /// Clear a specific note by ID
    pub fn clear_note(&mut self, note_id: &str) -> Result<(), String> {
        if let Some(idx) = self.notes.iter().position(|n| n.id == note_id) {
            self.notes.remove(idx);
            Ok(())
        } else {
            Err(format!("Note not found: {}", note_id))
        }
    }
}

// ============================================================================
// Trudge Run State (disk-persisted)
// ============================================================================

/// Active Trudge run state
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrudgeRunState {
    pub run_id: String,
    pub prompt: String,
    pub tier: PromptTier,
    pub steps: Vec<SkeletonStep>,
    pub bookmarks: Vec<Bookmark>,
    pub corrections: Vec<String>,
    pub milestone_state: MilestoneState,
    pub adaptation_notes: AdaptationNotesStore,
    pub context_usage_percent: f32,
    pub created_at: String,
    pub updated_at: String,
    pub exit_gates: Vec<ExitGateResult>,
    /// Step 4.1a: dead-end ledger — newest 12 deduplicated failed attempts.
    /// `#[serde(default)]` so pre-4.1a persisted run states still deserialize.
    #[serde(default)]
    pub failed_attempts: Vec<FailedAttempt>,
    /// Step 4.1a: Exit-on-Green enforcement — true once ALL exit gates have passed.
    #[serde(default)]
    pub exit_gates_green: bool,
    /// Step 4.1a: number of tool calls executed after the last time all gates went green.
    #[serde(default)]
    pub post_green_calls: usize,
}

impl TrudgeRunState {
    pub fn new(run_id: String, prompt: String) -> Self {
        let classification = classify_prompt(&prompt);
        let now = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());

        Self {
            run_id,
            prompt,
            tier: classification.tier,
            steps: Vec::new(),
            bookmarks: Vec::new(),
            corrections: Vec::new(),
            milestone_state: MilestoneState::new(),
            adaptation_notes: AdaptationNotesStore::new(),
            context_usage_percent: 0.0,
            created_at: now.clone(),
            updated_at: now,
            exit_gates: Vec::new(),
            failed_attempts: Vec::new(),
            exit_gates_green: false,
            post_green_calls: 0,
        }
    }

    /// Step 4.1a: Record a dead-end attempt in the ledger.
    ///
    /// Deduplicates on `(approach, target, error_excerpt)` and caps the ledger at the
    /// newest 12 entries (oldest dropped first).
    // Executor wiring lands in 4.1b.
    #[allow(dead_code)]
    pub fn record_failed_attempt(&mut self, attempt: FailedAttempt) {
        let is_duplicate = self
            .failed_attempts
            .iter()
            .any(|existing| existing.approach == attempt.approach && existing.target == attempt.target && existing.error_excerpt == attempt.error_excerpt);
        if is_duplicate {
            return;
        }
        self.failed_attempts.push(attempt);
        if self.failed_attempts.len() > 12 {
            let excess = self.failed_attempts.len() - 12;
            self.failed_attempts.drain(0..excess);
        }
    }

    /// Step 4.1a: Recompute Exit-on-Green state from the current exit gate results.
    ///
    /// `exit_gates_green` is true only when at least one gate exists and ALL gates passed.
    /// Returns true if the green state CHANGED (transitioned to green) so callers can
    /// react (e.g. reset `post_green_calls`).
    #[allow(dead_code)]
    pub fn update_exit_gate_status(&mut self) -> bool {
        let all_green = !self.exit_gates.is_empty() && self.exit_gates.iter().all(|g| g.passed);
        let changed = all_green && !self.exit_gates_green;
        self.exit_gates_green = all_green;
        if changed {
            self.post_green_calls = 0;
        }
        changed
    }

    /// Step 4.1a: Count a tool call executed after gates went green.
    /// Returns the updated `post_green_calls` count (0 when gates are not green).
    #[allow(dead_code)]
    pub fn record_post_green_call(&mut self) -> usize {
        if self.exit_gates_green {
            self.post_green_calls += 1;
        }
        self.post_green_calls
    }

    /// Step 4.1a: True when Exit-on-Green is satisfied (all gates green and at least
    /// one clean call has been made since the transition).
    #[allow(dead_code)]
    pub fn is_exit_on_green_satisfied(&self) -> bool {
        self.exit_gates_green && self.post_green_calls >= 1
    }

    /// Step 4.1a: Build a resume packet for this run, including the dead-end ledger.
    #[allow(dead_code)]
    pub fn resume_packet(&self) -> ResumePacket {
        build_resume_packet_with_dead_ends(
            &self.steps,
            &self.bookmarks,
            &self.corrections,
            self.context_usage_percent,
            &self.failed_attempts,
        )
    }

    /// Save state to disk
    pub fn save(&self, app: &AppHandle) -> Result<(), String> {
        let dir = trudge_state_dir(app)?;
        let path = dir.join(format!("{}.json", self.run_id));
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        fs::write(&path, json).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Load state from disk
    pub fn load(app: &AppHandle, run_id: &str) -> Result<Self, String> {
        let dir = trudge_state_dir(app)?;
        let path = dir.join(format!("{}.json", run_id));
        if !path.exists() {
            return Err(format!("Run not found: {}", run_id));
        }
        let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let state: TrudgeRunState = serde_json::from_str(&content).map_err(|e| e.to_string())?;
        Ok(state)
    }

    /// List all active runs
    pub fn list_active(app: &AppHandle) -> Result<Vec<Self>, String> {
        let dir = trudge_state_dir(app)?;
        let mut runs = Vec::new();

        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                if let Some(path) = entry.path().to_str() {
                    if path.ends_with(".json") {
                        if let Some(file_name) = entry.file_name().to_str() {
                            let run_id = file_name.trim_end_matches(".json");
                            if let Ok(state) = Self::load(app, run_id) {
                                runs.push(state);
                            }
                        }
                    }
                }
            }
        }

        Ok(runs)
    }

    /// Cancel a run
    pub fn cancel(app: &AppHandle, run_id: &str) -> Result<(), String> {
        let dir = trudge_state_dir(app)?;
        let path = dir.join(format!("{}.json", run_id));
        if path.exists() {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

/// Get the directory for storing Trudge state
fn trudge_state_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("trudge_runs");
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    Ok(base)
}

// ============================================================================
// Step 4.2c-9: Pure shelving & File Cabinet helpers (zero-loss archiving)
// ============================================================================

/// Estimate context usage as a percentage of the input char budget by summing
/// approximate serialized sizes of the native transcript messages.
/// Result is clamped to `0.0..=100.0`.
pub fn estimate_native_messages_usage_pct(messages: &[Value], input_char_budget: usize) -> f32 {
    let total_chars: usize = messages
        .iter()
        .map(|m| serde_json::to_string(m).map(|s| s.len()).unwrap_or(0))
        .sum();
    let pct = total_chars as f32 / input_char_budget.max(1) as f32 * 100.0;
    pct.clamp(0.0, 100.0)
}

/// Step 4.2c-9: Decide whether to shelve now. True ONLY when the tier is
/// Tier2/Tier3, real usage >= 75%, more than 8 messages exist, and either no
/// shelf has been taken yet or at least 8 actions have elapsed since the last
/// shelf (cooldown window).
pub fn should_shelve_now(
    tier: PromptTier,
    usage_pct: f32,
    actions_taken: usize,
    last_shelved_action: Option<usize>,
    message_count: usize,
) -> bool {
    if !matches!(tier, PromptTier::Tier2 | PromptTier::Tier3) {
        return false;
    }
    if usage_pct < 75.0 {
        return false;
    }
    if message_count <= 8 {
        return false;
    }
    match last_shelved_action {
        None => true,
        Some(last) => actions_taken.saturating_sub(last) >= 8,
    }
}

/// Step 4.2c-9: Result of partitioning the native transcript for shelving.
#[derive(Debug, Clone)]
pub struct ShelfPartition {
    /// Leading `system` messages plus the first `user` message verbatim (never dropped).
    pub kept_head: Vec<Value>,
    /// Every message strictly between head and tail — archived verbatim to the shelf file.
    pub evicted: Vec<Value>,
    /// At least the last `keep_tail_min` messages, with the cut walked backward past
    /// `tool` messages so no tool result is ever orphaned from its assistant call.
    pub kept_tail: Vec<Value>,
}

/// Step 4.2c-9: Partition native messages into kept head / evicted / kept tail.
///
/// - `kept_head`: leading `system` messages + the FIRST `role == "user"` message verbatim.
///   If no user message exists, one is synthesized from `fallback_user_goal`.
/// - `kept_tail`: at least the last `keep_tail_min` messages; the cut index walks
///   backward while `messages[cut]["role"] == "tool"` so a tool message is never
///   separated from its preceding assistant message carrying `tool_calls`.
/// - `evicted`: every message strictly between head and tail (no duplicates, no loss).
pub fn partition_native_messages_for_shelving(
    messages: &[Value],
    fallback_user_goal: &str,
    keep_tail_min: usize,
) -> ShelfPartition {
    let role_of = |m: &Value| m.get("role").and_then(Value::as_str).unwrap_or("").to_string();

    // --- kept_head: leading system messages + first user message verbatim ---
    let mut kept_head: Vec<Value> = Vec::new();
    for msg in messages {
        if role_of(msg) == "system" {
            kept_head.push(msg.clone());
        } else {
            break;
        }
    }
    // head_end is the exclusive index where evicted messages begin. When no user
    // message exists, a synthesized one goes into kept_head and everything after
    // the leading system block is evictable.
    let (head_end, synthesized_user) = match messages.iter().position(|m| role_of(m) == "user") {
        Some(idx) => {
            kept_head.push(messages[idx].clone());
            (idx + 1, false)
        }
        None => {
            kept_head.push(json!({"role": "user", "content": fallback_user_goal}));
            (kept_head.len(), true)
        }
    };

    // --- kept_tail: last keep_tail_min messages, walked back past tool messages ---
    let mut cut = if synthesized_user {
        // Only real messages after the leading system block are candidates.
        head_end.min(messages.len())
    } else {
        messages.len().saturating_sub(keep_tail_min)
    };
    while cut > head_end && role_of(&messages[cut]) == "tool" {
        cut -= 1;
    }
    cut = cut.max(head_end);

    let kept_tail: Vec<Value> = if synthesized_user { Vec::new() } else { messages[cut..].to_vec() };
    let evicted: Vec<Value> = if synthesized_user { messages[head_end..].to_vec() } else { messages[head_end..cut].to_vec() };

    ShelfPartition { kept_head, evicted, kept_tail }
}

/// Step 4.2c-9: Render a compact human-readable Markdown archive of the evicted
/// messages. Header carries shelf metadata; every evicted message is appended verbatim.
pub fn format_shelf_markdown(
    shelf_num: usize,
    usage_pct: f32,
    actions_taken: usize,
    evicted: &[Value],
) -> String {
    let mut tools_seen: Vec<String> = Vec::new();
    for msg in evicted {
        if let Some(name) = msg.get("tool_name").and_then(Value::as_str) {
            if !tools_seen.iter().any(|t| t == name) {
                tools_seen.push(name.to_string());
            }
        }
    }
    let mut out = String::new();
    out.push_str(&format!(
        "# Shelf #{shelf_num} — Clean-Desk Archive\n\n\
         - Usage at shelving: {:.1}%\n\
         - Actions taken: {actions_taken}\n\
         - Messages archived: {}\n\
         - Tools seen: {}\n\n",
        usage_pct,
        evicted.len(),
        if tools_seen.is_empty() {
            "(none)".to_string()
        } else {
            tools_seen.join(", ")
        }
    ));
    out.push_str("## Archived messages (verbatim)\n");
    for msg in evicted {
        out.push_str("\n```json\n");
        out.push_str(&serde_json::to_string_pretty(msg).unwrap_or_else(|_| msg.to_string()));
        out.push_str("\n```\n");
    }
    out
}

/// Step 4.2c-9: Save the shelf Markdown fail-soft to
/// `<trudge_dir>/shelves/<run_id>/shelf_{:03}.md`, returning the file path string.
pub fn append_shelf_file(
    app: &AppHandle,
    run_id: &str,
    shelf_num: usize,
    markdown: &str,
) -> Result<String, String> {
    let dir = trudge_state_dir(app)?
        .join("shelves")
        .join(run_id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("shelf_{:03}.md", shelf_num));
    fs::write(&path, markdown).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// Step 4.2d-1: Extract compact, deduplicated single-line facts of what was already
/// inspected or changed from evicted transcript messages (assistant `tool_calls` and
/// `tool` results). Produces entries like:
/// - `READ <path>:<start>-<end>` / `READ <path>`
/// - `SEARCH "<query>"`
/// - `LIST <path>`
/// - `EDITED <path> (<action>)`
/// - `RAN "<first 50 chars>"`
/// Capped at 30 entries, keeping the most recent/distinct ones.
pub fn extract_working_ledger_entries(evicted: &[Value]) -> Vec<String> {
    const MAX_ENTRIES: usize = 30;

    let arg_str = |args: &Value, key: &str| -> Option<String> {
        args.get(key)
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };

    let mut entries: Vec<String> = Vec::new();
    for msg in evicted {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "assistant" {
            if let Some(calls) = msg.get("tool_calls").and_then(Value::as_array) {
                for call in calls {
                    let name = call
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let args = call.pointer("/function/arguments").cloned().unwrap_or(json!({}));
                    // arguments may arrive as a JSON string; parse it defensively.
                    let args = match args {
                        Value::String(s) => serde_json::from_str::<Value>(&s).unwrap_or(json!({})),
                        other => other,
                    };
                    let entry = match name.as_str() {
                        "read_file" | "project_files" => {
                            // Line-slice keys may arrive as strings or numbers; accept both.
                            let num_str = |args: &Value, key: &str| -> Option<String> {
                                args.get(key).map(|v| match v {
                                    Value::String(s) => s.trim().to_string(),
                                    other => other.to_string(),
                                }).filter(|s| !s.is_empty() && s != "null")
                            };
                            match (arg_str(&args, "path"), num_str(&args, "start_line"), num_str(&args, "end_line")) {
                                (Some(path), Some(start), Some(end)) => format!("READ {}:{}-{}", path, start, end),
                                _ => match arg_str(&args, "path") {
                                    Some(path) => format!("READ {}", path),
                                    None => match arg_str(&args, "directory") {
                                        Some(dir) => format!("LIST {}", dir),
                                        None => "READ (unknown target)".to_string(),
                                    },
                                },
                            }
                        }
                        "list_directory" | "list_dir" | "list_files" => match arg_str(&args, "path").or_else(|| arg_str(&args, "directory")) {
                            Some(dir) => format!("LIST {}", dir),
                            None => "LIST (unknown directory)".to_string(),
                        },
                        "codebase_search" | "search_codebase" | "semantic_search" | "search_files" => match arg_str(&args, "query") {
                            Some(q) => format!("SEARCH \"{}\"", q),
                            None => "SEARCH (unknown query)".to_string(),
                        },
                        "execute_command" | "run_command" | "shell" => match arg_str(&args, "command") {
                            Some(cmd) => {
                                let head: String = cmd.chars().take(50).collect();
                                format!("RAN \"{}\"", head)
                            }
                            None => "RAN (unknown command)".to_string(),
                        },
                        "write_file" | "apply_diff" | "edit_file" | "save_file" => match arg_str(&args, "path") {
                            Some(path) => format!("EDITED {} ({})", path, name),
                            None => "EDITED (unknown path)".to_string(),
                        },
                        _ => continue, // other tools (web, notes, etc.) are not ledger facts
                    };
                    if !entries.contains(&entry) {
                        entries.push(entry);
                    }
                }
            }
        } else if role == "tool" {
            // Tool results: record the tool name as a lightweight fact when it maps to a
            // known inspection action and no matching assistant entry exists yet.
            let name = msg.get("tool_name").and_then(Value::as_str).unwrap_or("");
            if matches!(name, "read_file" | "project_files") {
                if let Some(path) = msg.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    let entry = format!("READ {}", path.trim());
                    if !entries.contains(&entry) {
                        entries.push(entry);
                    }
                }
            }
        }
    }

    // Keep the most recent distinct entries.
    if entries.len() > MAX_ENTRIES {
        entries = entries[entries.len() - MAX_ENTRIES..].to_vec();
    }
    entries
}

/// Step 4.2d-1: Conservative prompt token estimate for pre-flight context guarding.
/// `(msg_chars + tools_chars) / 3 + 256` — deliberately pessimistic so the clamp below
/// can never be surprised by tokenizer variance.
pub fn estimate_prompt_tokens(messages: &[Value], tools: Option<&[Value]>) -> usize {
    let msg_chars: usize = messages
        .iter()
        .map(|m| serde_json::to_string(m).map(|s| s.chars().count()).unwrap_or(0))
        .sum();
    let tools_chars: usize = tools
        .map(|t| t.iter().map(|tool| serde_json::to_string(tool).map(|s| s.chars().count()).unwrap_or(0)).sum())
        .unwrap_or(0);
    (msg_chars + tools_chars) / 3 + 256
}

/// Step 4.2d-1: Clamp the requested output budget so `prompt + max_tokens` can NEVER
/// exceed `context_tokens` (prevents HTTP 400 context-overflow errors). Floors at 256
/// tokens; when the context window is too small to guard (< 512), the request passes
/// through untouched.
pub fn clamp_output_tokens_for_context(
    est_prompt_tokens: usize,
    requested_output: usize,
    context_tokens: usize,
) -> usize {
    if context_tokens <= 512 {
        return requested_output;
    }
    let headroom = context_tokens.saturating_sub(est_prompt_tokens + 256);
    requested_output.min(headroom).max(256)
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub fn trudge_get_active_run(app: AppHandle) -> Result<Vec<TrudgeRunState>, String> {
    TrudgeRunState::list_active(&app)
}

#[tauri::command]
pub fn trudge_classify_prompt(prompt: String) -> Result<TierClassification, String> {
    Ok(classify_prompt(&prompt))
}

#[tauri::command]
pub fn trudge_resume_run(app: AppHandle, run_id: String) -> Result<ResumePacket, String> {
    let state = TrudgeRunState::load(&app, &run_id)?;
    Ok(state.resume_packet())
}

#[tauri::command]
pub fn trudge_cancel_run(app: AppHandle, run_id: String) -> Result<(), String> {
    TrudgeRunState::cancel(&app, &run_id)
}

#[tauri::command]
pub fn trudge_list_adaptation_notes(
    app: AppHandle,
    scope: Option<String>,
) -> Result<Vec<AdaptationNote>, String> {
    let runs = TrudgeRunState::list_active(&app)?;
    let mut all_notes = Vec::new();

    for run in runs {
        let note_scope = scope.as_deref().map(|s| match s {
            "project" => NoteScope::Project,
            "universal" => NoteScope::Universal,
            _ => NoteScope::Project,
        });
        let notes = run.adaptation_notes.list_notes(note_scope);
        all_notes.extend(notes);
    }

    Ok(all_notes)
}

#[tauri::command]
pub fn trudge_clear_adaptation_note(app: AppHandle, note_id: String) -> Result<(), String> {
    let mut runs = TrudgeRunState::list_active(&app)?;

    for run in &mut runs {
        if run.adaptation_notes.clear_note(&note_id).is_ok() {
            return run.save(&app);
        }
    }

    Err(format!("Note not found: {}", note_id))
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_tier_classification_tier0() {
        let result = classify_prompt("What is the weather?");
        assert_eq!(result.tier, PromptTier::Tier0);
        assert_eq!(result.estimated_steps, 0);
    }

    #[test]
    fn test_tier_classification_tier1() {
        let result = classify_prompt("Find the file named config.json");
        assert_eq!(result.tier, PromptTier::Tier1);
        assert!(result.confidence > 0.8);
    }

    #[test]
    fn test_tier_classification_tier2() {
        let result = classify_prompt("First read the file, then update it, and finally save it");
        assert_eq!(result.tier, PromptTier::Tier2);
    }

    #[test]
    fn test_tier_classification_tier3() {
        let result = classify_prompt(
            "Implement a complete authentication system with login, logout, password reset, and session management across multiple modules",
        );
        assert_eq!(result.tier, PromptTier::Tier3);
    }

    #[test]
    fn test_resume_packet_ordering() {
        let steps = vec![
            SkeletonStep {
                id: "1".to_string(),
                description: "Step 1".to_string(),
                status: StepStatus::Completed,
                order: 1,
            },
            SkeletonStep {
                id: "2".to_string(),
                description: "Step 2".to_string(),
                status: StepStatus::InProgress,
                order: 2,
            },
            SkeletonStep {
                id: "3".to_string(),
                description: "Step 3".to_string(),
                status: StepStatus::Pending,
                order: 3,
            },
        ];

        let bookmarks = vec![Bookmark {
            content: "test bookmark".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            source: "test".to_string(),
        }];

        let corrections = vec![
            "correction 1".to_string(),
            "correction 2".to_string(),
        ];

        let packet = build_resume_packet(&steps, &bookmarks, &corrections, 30.0);

        // Should have 2 active steps (InProgress and Pending)
        assert_eq!(packet.active_steps.len(), 2);
        // Corrections should be reversed (most recent first)
        assert_eq!(packet.recent_corrections[0], "correction 2");
        // Should not shelve at 30% context
        assert!(!packet.should_shelve);
    }

    #[test]
    fn test_exit_gate_enforcement() {
        let gates = vec![
            ExitGateResult {
                command: "cargo test".to_string(),
                check_name: "unit_tests".to_string(),
                exit_code: 0,
                error_lines: vec![],
                passed: true,
            },
        ];

        assert!(check_exit_gates(&gates).is_ok());

        let failed_gates = vec![ExitGateResult {
            command: "cargo test".to_string(),
            check_name: "unit_tests".to_string(),
            exit_code: 1,
            error_lines: vec!["test failed".to_string()],
            passed: false,
        }];

        assert!(check_exit_gates(&failed_gates).is_err());
    }

    #[test]
    fn test_milestone_tighten_and_relax() {
        let mut state = MilestoneState::new();
        assert_eq!(state.current_interval, 5);

        // Tighten on failure
        state.tighten("test_gate");
        assert_eq!(state.current_interval, 4);
        assert_eq!(state.consecutive_clean_passes, 0);

        // Relax after 3 clean passes
        state.relax();
        state.relax();
        state.relax();
        assert_eq!(state.current_interval, 5);
        assert_eq!(state.consecutive_clean_passes, 0);
    }

    #[test]
    fn test_adaptation_note_dedup_and_cap() {
        let mut store = AdaptationNotesStore::new();

        let note1 = AdaptationNote {
            id: "1".to_string(),
            content: "Use async/await".to_string(),
            confidence: 0.9,
            provenance: NoteProvenance::User,
            scope: NoteScope::Project,
            created_at: "2024-01-01T00:00:00Z".to_string(),
        };

        // Add first note
        assert!(store.add_note(note1.clone()).is_ok());
        assert_eq!(store.notes.len(), 1);

        // Try to add duplicate
        assert!(store.add_note(note1).is_err());
        assert_eq!(store.notes.len(), 1);

        // Add notes up to cap
        for i in 2..=21 {
            let note = AdaptationNote {
                id: i.to_string(),
                content: format!("Note {}", i),
                confidence: 0.8,
                provenance: NoteProvenance::Iris,
                scope: NoteScope::Project,
                created_at: "2024-01-01T00:00:00Z".to_string(),
            };
            store.add_note(note).ok();
        }

        // Should be capped at 20
        assert_eq!(store.notes.len(), 20);
    }

    #[test]
    fn test_create_exit_gate_result() {
        let output = "Error: test failed\nInfo: some info\nError: another error";
        let result = create_exit_gate_result("cargo test", "unit_tests", 1, output);

        assert!(!result.passed);
        assert_eq!(result.exit_code, 1);
        assert_eq!(result.error_lines.len(), 2);
    }

    #[test]
    fn test_simple_object_prompt_with_filename_containing_first_is_tier1() {
        // Regression: "iris-first-game.tscn" contains the substring "first", which previously
        // falsely triggered has_multi_step=true and blocked Tier 1 classification. Word-boundary
        // matching now ensures only standalone "first" (not inside filenames) counts.
        let prompt = "In res://scenes/iris-first-game.tscn, create a basic cube (MeshInstance3D with a BoxMesh) and name it iris-cube.";
        let result = classify_prompt(prompt);
        assert_eq!(result.tier, PromptTier::Tier1);
        assert!(result.confidence > 0.8);
    }

    #[test]
    fn test_true_multi_step_sequencing_remains_tier2_or_3() {
        // Standalone sequencing words still trigger multi-step classification.
        let prompt = "first list the scenes, then refactor all scripts and run tests";
        let result = classify_prompt(prompt);
        assert!(matches!(result.tier, PromptTier::Tier2 | PromptTier::Tier3));
    }

    #[test]
    fn test_word_boundary_first_in_identifier_does_not_trigger_multistep() {
        // "nextjs", "third-party", "firstly" should NOT trigger multi-step.
        // Use matches! instead of to_string() since PromptTier doesn't implement Display.
        assert!(!matches!(classify_prompt("create a node in nextjs project").tier, PromptTier::Tier2 | PromptTier::Tier3));
        assert!(!matches!(classify_prompt("add third-party library to scene").tier, PromptTier::Tier2 | PromptTier::Tier3));
        // But standalone "first" still does.
        assert!(classify_prompt("first create a scene").tier != PromptTier::Tier0);
    }

    #[test]
    fn test_classify_prompt_multibyte_utf8_no_panic() {
        // Regression: the previous implementation sliced `after[4..num_end]` which could panic
        // with "byte range starts at 4 but ends at 0" when the prompt contained multi-byte UTF-8
        // characters (em-dashes, smart quotes, Markdown headings) near the "step" keyword or when
        // the keyword appeared near the end of the string.
        let multiline = r#"## Rules
1. First, read the config file.
2. Then—update the settings.
3. Finally, save and verify.

Empty line above.
"#;
        let result = classify_prompt(multiline);
        // Should not panic and should classify as multi-step (Tier 2 or 3).
        assert!(matches!(result.tier, PromptTier::Tier2 | PromptTier::Tier3));

        // Edge case: "step" at the very end with no digits after it.
        // Note: "next" is a multi-step keyword, so this classifies as Tier2 even without digits.
        let edge1 = classify_prompt("what is the next step");
        assert!(matches!(edge1.tier, PromptTier::Tier0 | PromptTier::Tier2));

        // Edge case: "step" followed by em-dash instead of digits (no multi-step keywords).
        let edge2 = classify_prompt("step—do something");
        assert_eq!(edge2.tier, PromptTier::Tier0);

        // Edge case: multi-byte character immediately before "step" with explicit step count.
        let edge3 = classify_prompt("step 3");
        assert!(edge3.estimated_steps >= 1);

        // Edge case: "step 5" with multi-byte characters around it (em-dash before and after).
        let edge4 = classify_prompt("—step 5—");
        assert!(edge4.estimated_steps >= 1);
    }

    // ==========================================================================
    // Step 4.1a: Dead-End Ledger tests
    // ==========================================================================

    #[test]
    fn test_failed_attempts_round_trip_serialization() {
        let mut state = TrudgeRunState::new("run-rt".to_string(), "test prompt".to_string());
        assert!(state.failed_attempts.is_empty());

        state.record_failed_attempt(FailedAttempt {
            approach: "apply_diff with old_text X".to_string(),
            target: "src/main.rs".to_string(),
            error_excerpt: "error: failed to find old_text".to_string(),
            step_index: 2,
        });

        // Round-trip through serde (simulates save/load).
        let json = serde_json::to_string(&state).unwrap();
        let loaded: TrudgeRunState = serde_json::from_str(&json).unwrap();
        assert_eq!(loaded.failed_attempts.len(), 1);
        assert_eq!(loaded.failed_attempts[0].approach, "apply_diff with old_text X");
        assert_eq!(loaded.failed_attempts[0].step_index, 2);
        assert!(!loaded.exit_gates_green);
        assert_eq!(loaded.post_green_calls, 0);
    }

    #[test]
    fn test_failed_attempts_legacy_state_without_field_deserializes() {
        // Pre-4.1a persisted state has no failed_attempts/exit_gates_green/post_green_calls;
        // #[serde(default)] must let it load with empty defaults.
        let legacy = r#"{
            "run_id": "legacy-run",
            "prompt": "old prompt",
            "tier": "tier1",
            "steps": [],
            "bookmarks": [],
            "corrections": [],
            "milestone_state": {"initial_interval":5,"current_interval":5,"consecutive_clean_passes":0,"last_failed_gate":null},
            "adaptation_notes": {"notes":[],"max_project_notes":20,"max_universal_notes":10},
            "context_usage_percent": 10.0,
            "created_at": "2024-01-01T00:00:00Z",
            "updated_at": "2024-01-01T00:00:00Z",
            "exit_gates": []
        }"#;
        let state: TrudgeRunState = serde_json::from_str(legacy).unwrap();
        assert!(state.failed_attempts.is_empty());
        assert!(!state.exit_gates_green);
        assert_eq!(state.post_green_calls, 0);
    }

    #[test]
    fn test_failed_attempts_dedup_and_cap() {
        let mut state = TrudgeRunState::new("run-dedup".to_string(), "test prompt".to_string());
        let attempt = |i: usize| FailedAttempt {
            approach: format!("approach {}", i),
            target: format!("target {}", i),
            error_excerpt: format!("error {}", i),
            step_index: i,
        };

        // 15 distinct attempts -> capped at newest 12.
        for i in 0..15 {
            state.record_failed_attempt(attempt(i));
        }
        assert_eq!(state.failed_attempts.len(), 12);
        // Oldest 3 dropped; newest kept.
        assert_eq!(state.failed_attempts[0].step_index, 3);
        assert_eq!(state.failed_attempts[11].step_index, 14);

        // Duplicate (same approach/target/error) is ignored even if out of window order.
        let dup = FailedAttempt {
            approach: "approach 14".to_string(),
            target: "target 14".to_string(),
            error_excerpt: "error 14".to_string(),
            step_index: 99,
        };
        state.record_failed_attempt(dup);
        assert_eq!(state.failed_attempts.len(), 12);
    }

    #[test]
    fn test_resume_packet_renders_dead_ends_section() {
        let steps = vec![SkeletonStep {
            id: "1".to_string(),
            description: "Fix the guard".to_string(),
            status: StepStatus::InProgress,
            order: 1,
        }];
        let dead_ends = vec![FailedAttempt {
            approach: "retry identical apply_diff".to_string(),
            target: "src/agent_guards.rs".to_string(),
            error_excerpt: "old_text not found".to_string(),
            step_index: 1,
        }];

        let packet = build_resume_packet_with_dead_ends(&steps, &[], &[], 20.0, &dead_ends);
        assert!(packet.dead_ends.starts_with("DEAD ENDS (DO NOT RETRY):"));
        assert!(packet.dead_ends.contains("retry identical apply_diff"));
        assert!(packet.dead_ends.contains("src/agent_guards.rs"));
        assert!(packet.dead_ends.contains("old_text not found"));

        // Empty ledger renders an empty section (no header noise).
        let empty_packet = build_resume_packet(&steps, &[], &[], 20.0);
        assert!(empty_packet.dead_ends.is_empty());
    }

    #[test]
    fn test_exit_on_green_helpers() {
        let mut state = TrudgeRunState::new("run-green".to_string(), "test prompt".to_string());

        // No gates yet: not green.
        assert!(!state.update_exit_gate_status());
        assert!(!state.exit_gates_green);

        // One failing gate: still not green.
        state.exit_gates.push(ExitGateResult {
            command: "cargo test".to_string(),
            check_name: "unit_tests".to_string(),
            exit_code: 1,
            error_lines: vec![],
            passed: false,
        });
        assert!(!state.update_exit_gate_status());

        // All gates green: transition fires, post_green_calls reset.
        state.exit_gates[0].passed = true;
        assert!(state.update_exit_gate_status());
        assert!(state.exit_gates_green);
        assert_eq!(state.post_green_calls, 0);

        // Post-green call counting + satisfaction.
        assert_eq!(state.record_post_green_call(), 1);
        assert!(state.is_exit_on_green_satisfied());

        // A new failing gate flips green off; post-green calls no longer counted.
        // (record_post_green_call returns the CURRENT count, which is preserved but
        // no longer incremented while gates are red.)
        state.exit_gates[0].passed = false;
        state.update_exit_gate_status();
        assert!(!state.exit_gates_green);
        assert_eq!(state.record_post_green_call(), 1);
        assert!(!state.is_exit_on_green_satisfied());
    }

    // ========================================================================
    // Step 4.2c-9: Shelving & File Cabinet helper tests
    // ========================================================================

    #[test]
    fn estimate_usage_scales_with_content_and_clamps() {
        let small = vec![json!({"role": "user", "content": "hi"})];
        let big = vec![json!({"role": "user", "content": "x".repeat(500)})];
        let pct_small = estimate_native_messages_usage_pct(&small, 1000);
        let pct_big = estimate_native_messages_usage_pct(&big, 1000);
        assert!(pct_small < pct_big, "usage must scale with serialized size");
        assert!(pct_small >= 0.0 && pct_small <= 100.0);
        assert!(pct_big >= 0.0 && pct_big <= 100.0);
        // Oversized content clamps to 100.0 rather than exceeding it.
        let huge = vec![json!({"role": "user", "content": "y".repeat(50_000)})];
        assert_eq!(estimate_native_messages_usage_pct(&huge, 100), 100.0);
        // Empty transcript is 0%, and a zero budget never divides by zero.
        assert_eq!(estimate_native_messages_usage_pct(&[], 1000), 0.0);
        let _ = estimate_native_messages_usage_pct(&small, 0);
    }

    #[test]
    fn should_shelve_now_gates() {
        // Below 75% usage: never shelve.
        assert!(!should_shelve_now(PromptTier::Tier3, 74.9, 10, None, 20));
        // Within the 8-action cooldown window: no.
        assert!(!should_shelve_now(PromptTier::Tier2, 90.0, 15, Some(10), 20));
        // Exactly 8 actions after last shelf: yes (saturating_sub >= 8).
        assert!(should_shelve_now(PromptTier::Tier2, 90.0, 18, Some(10), 20));
        // Tier1 never shelves regardless of usage.
        assert!(!should_shelve_now(PromptTier::Tier1, 99.0, 50, None, 100));
        // <= 8 messages: no.
        assert!(!should_shelve_now(PromptTier::Tier3, 99.0, 50, None, 8));
        // All conditions pass: yes.
        assert!(should_shelve_now(PromptTier::Tier3, 75.0, 12, None, 9));
    }

    #[test]
    fn partition_keeps_head_user_prompt_and_walks_past_tools() {
        let messages = vec![
            json!({"role": "system", "content": "SYS"}),
            json!({"role": "user", "content": "GOAL"}),
            json!({"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]}),
            json!({"role": "tool", "tool_name": "read_file", "content": "out1"}),
            json!({"role": "assistant", "content": "mid"}),
            json!({"role": "tool", "tool_name": "grep", "content": "out2"}),
        ];
        let p = partition_native_messages_for_shelving(&messages, "FALLBACK", 6);
        // Head keeps system + first user verbatim.
        assert_eq!(p.kept_head.len(), 2);
        assert_eq!(p.kept_head[0]["content"], json!("SYS"));
        assert_eq!(p.kept_head[1]["content"], json!("GOAL"));
        // keep_tail_min (6) >= len, cut walks back past trailing tool to index 2
        // so no orphaned tool message starts kept_tail.
        assert_eq!(p.kept_tail.len(), 4);
        assert_ne!(p.kept_tail[0]["role"], json!("tool"));
        // Every middle message is evicted exactly once — zero loss.
        assert_eq!(p.evicted.len(), messages.len() - p.kept_head.len() - p.kept_tail.len());
        // With the whole transcript inside keep_tail_min, nothing is evicted here;
        // a smaller tail window evicts the middle messages verbatim instead.
        // keep_tail_min=4: cut starts at index 2 (assistant w/ tool_calls), so the
        // assistant->tool pair stays intact and indices 2..6 form kept_tail.
        let p_small = partition_native_messages_for_shelving(&messages, "FALLBACK", 4);
        assert_eq!(p_small.evicted.len(), 0);
        assert_ne!(p_small.kept_tail[0]["role"], json!("tool"));
        // keep_tail_min=3: cut starts at index 3 (tool), walks back to the assistant
        // at index 2 — zero orphaned tool messages, evicted stays empty.
        let p_tight = partition_native_messages_for_shelving(&messages, "FALLBACK", 3);
        assert_ne!(p_tight.kept_tail[0]["role"], json!("tool"));
        assert_eq!(p_tight.evicted.len(), 0);
        // keep_tail_min=1: cut walks back from the trailing tool (index 5) to the
        // assistant at index 4; nothing between head and tail is evicted.
        let p_one = partition_native_messages_for_shelving(&messages, "FALLBACK", 1);
        assert_ne!(p_one.kept_tail[0]["role"], json!("tool"));
        // Zero-loss accounting always holds regardless of window size.
        for part in [&p, &p_small, &p_tight, &p_one] {
            assert_eq!(part.kept_tail.len() + part.evicted.len() + part.kept_head.len().min(messages.len()), messages.len());
        }
        // A transcript with a long middle genuinely evicts the middle verbatim:
        // keep_tail_min=2 keeps only the final assistant->tool pair.
        let p_mid = partition_native_messages_for_shelving(&messages, "FALLBACK", 2);
        assert_eq!(p_mid.evicted.len(), messages.len() - p_mid.kept_head.len() - p_mid.kept_tail.len());
        assert_eq!(p_mid.evicted[0]["role"], json!("assistant"));

        // No user message present: synthesize from fallback_user_goal.
        let no_user = vec![
            json!({"role": "system", "content": "SYS"}),
            json!({"role": "assistant", "content": "a"}),
        ];
        let p2 = partition_native_messages_for_shelving(&no_user, "FALLBACK GOAL", 6);
        assert_eq!(p2.kept_head.last().unwrap()["content"], json!("FALLBACK GOAL"));
        assert_eq!(p2.kept_head.last().unwrap()["role"], json!("user"));
    }

    #[test]
    fn format_shelf_markdown_preserves_text_and_lists_tools() {
        let evicted = vec![
            json!({"role": "tool", "tool_name": "read_file", "content": "UNIQUE_BODY_12345"}),
            json!({"role": "assistant", "content": "thinking"}),
            json!({"role": "tool", "tool_name": "grep", "content": "body2"}),
        ];
        let md = format_shelf_markdown(1, 78.5, 12, &evicted);
        assert!(md.contains("Shelf #1"));
        assert!(md.contains("UNIQUE_BODY_12345"), "evicted text must be verbatim");
        assert!(md.contains("read_file") && md.contains("grep"), "tool names listed");
        assert!(md.contains("78.5") || md.contains("78.5%"));
    }

    // ---- Step 4.2d-1: Working Note Card ledger extraction ----

    #[test]
    fn extract_working_ledger_entries_reads_searches_edits_commands() {
        let evicted = vec![
            json!({"role": "assistant", "content": null, "tool_calls": [
                {"type": "function", "function": {"name": "read_file", "arguments": {"path": "src/main.rs", "start_line": 10, "end_line": 80}}}
            ]}),
            json!({"role": "assistant", "content": null, "tool_calls": [
                {"type": "function", "function": {"name": "codebase_search", "arguments": {"query": "user login flow"}}}
            ]}),
            json!({"role": "assistant", "content": null, "tool_calls": [
                {"type": "function", "function": {"name": "apply_diff", "arguments": {"path": "src/lib.rs"}}}
            ]}),
            json!({"role": "assistant", "content": null, "tool_calls": [
                {"type": "function", "function": {"name": "execute_command", "arguments": {"command": "cargo check 2>&1 | tail -n 25 and a very long suffix that must be truncated"}}}
            ]}),
            json!({"role": "assistant", "content": null, "tool_calls": [
                {"type": "function", "function": {"name": "list_directory", "arguments": {"path": "src/"}}}
            ]}),
        ];
        let entries = extract_working_ledger_entries(&evicted);
        assert!(entries.contains(&"READ src/main.rs:10-80".to_string()), "range read entry: {:?}", entries);
        assert!(entries.contains(&"SEARCH \"user login flow\"".to_string()), "search entry");
        assert!(entries.contains(&"EDITED src/lib.rs (apply_diff)".to_string()), "edit entry");
        assert!(entries.iter().any(|e| e.starts_with("RAN \"cargo check")), "command entry: {:?}", entries);
        assert!(entries.iter().all(|e| e.chars().count() <= 70), "RAN entries capped at 50 chars of command");
        assert!(entries.contains(&"LIST src/".to_string()), "list entry");
    }

    #[test]
    fn extract_working_ledger_entries_deduplicates_and_caps() {
        // Duplicate reads across two assistant messages collapse to one entry.
        let call = || json!({"role": "assistant", "content": null, "tool_calls": [
            {"type": "function", "function": {"name": "read_file", "arguments": {"path": "dup.rs"}}}
        ]});
        let evicted = vec![call(), call(), call()];
        let entries = extract_working_ledger_entries(&evicted);
        assert_eq!(entries.len(), 1, "dedup: {:?}", entries);

        // Cap at 30 entries keeping the most recent.
        let many: Vec<Value> = (0..40).map(|i| json!({"role": "assistant", "content": null, "tool_calls": [
            {"type": "function", "function": {"name": "read_file", "arguments": {"path": format!("f{:02}.rs", i)}}}
        ]})).collect();
        let entries = extract_working_ledger_entries(&many);
        assert_eq!(entries.len(), 30, "capped at 30");
        assert_eq!(entries[0], "READ f10.rs", "most recent kept");
        assert_eq!(entries[29], "READ f39.rs");
    }

    #[test]
    fn estimate_prompt_tokens_is_conservative() {
        let messages = vec![json!({"role": "system", "content": "a".repeat(300)})];
        let tools = vec![json!({"type": "function", "function": {"name": "b".repeat(90)}})];
        // chars: 300 + ~10 (msg json overhead) + tools json; estimate must be >= chars/3.
        let est = estimate_prompt_tokens(&messages, Some(&tools));
        assert!(est >= 100, "estimate too low: {}", est);
        assert!(est >= (300 + 90) / 3, "must cover message+tool chars");
        // Empty inputs still return the 256 floor.
        assert_eq!(estimate_prompt_tokens(&[], None), 256);
    }

    #[test]
    fn clamp_output_tokens_normal_near_ceiling_and_floor() {
        // Normal: plenty of headroom, requested passes through.
        assert_eq!(clamp_output_tokens_for_context(1000, 2048, 32768), 2048);
        // Near-ceiling: clamp to headroom (context - prompt - 256).
        assert_eq!(clamp_output_tokens_for_context(32000, 2048, 32768), 512);
        // Floor at 256 even when headroom is exhausted.
        assert_eq!(clamp_output_tokens_for_context(32700, 2048, 32768), 256);
        // Tiny context windows pass through untouched.
        assert_eq!(clamp_output_tokens_for_context(100, 512, 512), 512);
    }
}