use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelBudget {
    pub context_tokens: usize,
    pub output_tokens: usize,
    pub max_actions: usize,
    pub review_interval: usize,
    pub observation_chars: usize,
    pub request_timeout_secs: u64,
    #[serde(default)]
    pub research: ResearchBudget,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchBudget {
    pub suggested_sources: usize,
    pub max_searches: usize,
    pub max_reads: usize,
    pub max_reviews: usize,
    pub notebook_chars: usize,
}

impl Default for ResearchBudget {
    fn default() -> Self { Self::for_capacity(7.0, 4096, 4) }
}

impl ResearchBudget {
    pub fn for_capacity(model_billions: f64, context_tokens: usize, available_gib: u64) -> Self {
        let model_scope = ((model_billions.max(1.0) / 7.0).sqrt() * 3.0).round() as usize;
        let context_scope = (context_tokens / 1800).clamp(2, 10);
        let memory_scope = if available_gib < 2 { 2 } else if available_gib < 6 { 4 } else { 10 };
        let suggested_sources = model_scope.clamp(2, 10).min(context_scope).min(memory_scope);
        Self {
            suggested_sources,
            max_searches: (suggested_sources * 2 + 2).min(20),
            max_reads: (suggested_sources * 3 + 2).min(30),
            max_reviews: (suggested_sources + 3).min(10),
            notebook_chars: (context_tokens / 2).clamp(900, 6000),
        }
    }
}

impl ModelBudget {
    pub fn apply_persistence_mode(&mut self, mode: &str) {
        let multiplier=if mode=="testing" {3} else {2};
        self.max_actions=self.max_actions.saturating_mul(multiplier).min(192);
        self.research.max_searches=self.research.max_searches.saturating_mul(multiplier).min(40);
        self.research.max_reads=self.research.max_reads.saturating_mul(multiplier).min(60);
        self.research.max_reviews=self.research.max_reviews.saturating_mul(multiplier).max(12).min(36);
    }

    /// Scale the action/research budget to the request's assessed effort so a trivial question
    /// resolves fast instead of spinning through a full research loop, while deep work keeps the
    /// full allowance. Normal leaves the persistence-mode budget unchanged.
    pub fn apply_effort(&mut self, effort: &str) {
        if effort == "trivial" {
            self.max_actions = self.max_actions.min(6);
            self.research.max_searches = self.research.max_searches.min(2);
            self.research.max_reads = self.research.max_reads.min(2);
            self.research.max_reviews = self.research.max_reviews.min(2);
            self.research.suggested_sources = 1;
        }
    }

    /// Context ceiling by RAM tier. High-memory Apple Silicon machines (64 GB unified) can run
    /// 64K-128K contexts; 24-47 GiB machines scale to 32K; smaller machines keep the
    /// conservative 4096/8192/16384 limits.
    fn context_ceiling(memory_gib: u64) -> usize {
        if memory_gib >= 48 { 131072 } else if memory_gib >= 24 { 32768 } else { 16384 }
    }

    pub fn for_capacity(memory_gib: u64, model_billions: f64, model_context: usize) -> Self {
        let constrained = memory_gib < 12 || (memory_gib <= 16 && model_billions >= 12.0);
        let context_tokens = if constrained { 4096 } else if memory_gib <= 16 { 8192 } else { Self::context_ceiling(memory_gib) }
            .min(model_context.max(2048));
        // Step 1.3b: raise the output clamp so reasoning models (where thinking +
        // response share num_predict) do not hit premature "response length limit"
        // pauses on long outputs. 8192 on >= 48 GiB, 4096 on >= 24 GiB.
        let raw_output = if context_tokens <= 2048 { 512 } else if constrained { 1024 }
            else if memory_gib >= 48 { 8192 } else if memory_gib >= 24 { 4096 } else { 2048 };
        let output_tokens = raw_output.min((context_tokens / 2).max(512));
        Self {
            context_tokens,
            output_tokens,
            max_actions: if constrained || model_billions < 10.0 { 64 } else { 48 },
            review_interval: if constrained || model_billions < 10.0 { 3 } else { 5 },
            observation_chars: if constrained { 2400 } else { 5000 },
            request_timeout_secs: if constrained { 600 } else { 360 },
            research: ResearchBudget::for_capacity(model_billions, context_tokens, memory_gib.saturating_sub(4)),
        }
    }

    pub fn input_char_budget(&self) -> usize {
        self.context_tokens.saturating_sub(self.output_tokens + 256) * 3
    }

    /// Apply a user/configured context window (e.g. Basalt-Ada's 98K on the RTX 4060 PC).
    /// Values below 4096 are ignored so the budget stays sane; large windows are clamped to
    /// 262_144. When the context reaches 65_536+ the output budget is raised to at least
    /// 8192 so long PC turns are not capped at the old 4096 limit.
    #[allow(dead_code)]
    pub fn with_configured_context(mut self, configured_ctx: usize) -> Self {
        if configured_ctx >= 4096 {
            self.context_tokens = configured_ctx.clamp(4096, 262_144);
            if self.context_tokens >= 65_536 {
                self.output_tokens = self.output_tokens.max(8192);
            }
        }
        self
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanItem {
    pub title: String,
    pub acceptance: String,
    #[serde(default = "default_true")]
    pub requires_evidence: bool,
}

fn default_true() -> bool { true }

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum AgentAction {
    Plan { steps: Vec<PlanItem> },
    Refine { step_id: u32, steps: Vec<PlanItem> },
    Tool { tool: String, arguments: Value },
    Checkpoint { step_id: u32, summary: String, evidence: Vec<u64> },
    Review { summary: String },
    Resume,
    Finish { message: String },
    Pause { reason: String },
}

impl AgentAction {
    pub fn parse(text: &str) -> Result<Self, String> {
        serde_json::from_str(text.trim()).map_err(|err| format!("Invalid agent action: {err}"))
    }

    pub fn from_response(text: &str) -> Result<Self, String> {
        let trimmed = text.trim();
        if trimmed.is_empty() { return Err("The model returned an empty response.".into()); }
        let candidate = trimmed.strip_prefix("```json").or_else(|| trimmed.strip_prefix("```"))
            .and_then(|body| body.trim().strip_suffix("```"))
            .map(str::trim).unwrap_or(trimmed);
        if candidate.starts_with('{') {
            let first = serde_json::Deserializer::from_str(candidate).into_iter::<Value>().next()
                .ok_or("Empty JSON response")?.map_err(|err| format!("Incomplete or invalid JSON response: {err}"))?;
            if first.get("action").is_some() {
                return serde_json::from_value(first).map_err(|err| format!("Invalid agent action: {err}"));
            }
            let value: Value = serde_json::from_str(candidate).map_err(|err| format!("Incomplete or invalid JSON response: {err}"))?;
            if value.get("action").is_some() { return Self::parse(candidate); }
        }
        if text.match_indices('{').any(|(offset, _)| text[offset + 1..].trim_start().starts_with("\"action\"")) {
            return Err("A tool/control request was mixed with answer text. Return exactly one complete action object, without prose or predicted results.".into());
        }
        Ok(Self::Finish { message: text.to_string() })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus { Pending, Complete }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStep {
    pub id: u32,
    pub parent_id: Option<u32>,
    pub title: String,
    pub acceptance: String,
    pub requires_evidence: bool,
    pub status: StepStatus,
    pub notes: String,
    pub evidence: Vec<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub id: u64,
    pub tool: String,
    pub ok: bool,
    pub read_only: bool,
    #[serde(default)]
    pub scope: String,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus { Running, Paused, Blocked, Completed, Cancelled }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    pub id: u32,
    pub text: String,
    /// "open", "done" or "dropped".
    pub status: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTask {
    pub id: String,
    pub tab_id: u32,
    pub project_id: Option<String>,
    pub goal: String,
    pub model: String,
    pub status: TaskStatus,
    pub steps: Vec<TaskStep>,
    pub observations: Vec<Observation>,
    pub review: String,
    pub actions_since_review: usize,
    pub total_actions: usize,
    pub pending_writes: Vec<u64>,
    pub last_message: String,
    #[serde(default)]
    pub reasoning_log: Vec<Value>,
    #[serde(default)]
    pub checklist: Vec<ChecklistItem>,
    /// ID of the last successful (`ok == true`) observation that was present when the most
    /// recent "Progress review" was recorded. `None` means no review has been recorded yet.
    /// Used by the executor to suppress back-to-back reviews when no NEW successful evidence
    /// has arrived since the last review.
    #[serde(default)]
    pub last_reviewed_ok_obs_id: Option<u64>,
    /// Sprint 3C-5e: When true, legacy manual-checkpoint rejection gates are bypassed for
    /// Autopilot / Tier 1 native-direct runs. Successful tool observations are auto-attached
    /// as evidence instead of rejecting for manual JSON Checkpoint forms.
    #[serde(default)]
    pub autopilot: bool,
}

impl AgentTask {
    pub fn new(id: String, tab_id: u32, project_id: Option<String>, goal: String, model: String) -> Self {
        Self {
            id, tab_id, project_id, goal, model,
            status: TaskStatus::Running,
            steps: Vec::new(), observations: Vec::new(), review: String::new(),
            actions_since_review: 0, total_actions: 0, pending_writes: Vec::new(),
            last_message: String::new(),
            reasoning_log: Vec::new(),
            checklist: Vec::new(),
            last_reviewed_ok_obs_id: None,
            autopilot: false,
        }
    }

    pub fn set_checklist(&mut self, items: &[String]) {
        self.checklist = items.iter().map(|text| text.trim()).filter(|text| !text.is_empty()).take(12).enumerate()
            .map(|(index, text)| ChecklistItem { id: index as u32 + 1, text: excerpt(text, 200), status: "open".into(), note: String::new() })
            .collect();
    }

    pub fn open_checklist(&self) -> Vec<&ChecklistItem> {
        self.checklist.iter().filter(|item| item.status == "open").collect()
    }

    pub fn render_checklist(&self) -> String {
        if self.checklist.is_empty() { return String::new(); }
        let lines = self.checklist.iter().map(|item| {
            let mark = match item.status.as_str() { "done" => "[x]", "dropped" => "[-]", _ => "[ ]" };
            if item.note.is_empty() { format!("{mark} {}. {}", item.id, item.text) } else { format!("{mark} {}. {} ({})", item.id, item.text, item.note) }
        }).collect::<Vec<_>>().join("\n");
        format!("Requirements checklist — cover EVERY open item before finishing; edit it with update_checklist (check, add, edit or drop items) as you learn more:\n{lines}")
    }

    /// Apply a model-issued edit: {check:[ids], uncheck:[ids], add:[text], edit:[{id,text}], drop:[ids], note:{id:text}}.
    pub fn apply_checklist_update(&mut self, args: &Value) -> Result<String, String> {
        let ids = |key: &str| args.get(key).and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_u64).map(|id| id as u32).collect::<Vec<_>>()).unwrap_or_default();
        let mut changed = 0usize;
        for (key, status) in [("check", "done"), ("uncheck", "open"), ("drop", "dropped")] {
            for id in ids(key) {
                let item = self.checklist.iter_mut().find(|item| item.id == id).ok_or(format!("Checklist item {id} does not exist"))?;
                item.status = status.into();
                changed += 1;
            }
        }
        if let Some(edits) = args.get("edit").and_then(Value::as_array) {
            for edit in edits {
                let id = edit.get("id").and_then(Value::as_u64).ok_or("Each edit needs an id")? as u32;
                let text = edit.get("text").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).ok_or("Each edit needs nonempty text")?;
                let item = self.checklist.iter_mut().find(|item| item.id == id).ok_or(format!("Checklist item {id} does not exist"))?;
                item.text = excerpt(text, 200);
                changed += 1;
            }
        }
        if let Some(notes) = args.get("note").and_then(Value::as_object) {
            for (key, value) in notes {
                let Some(id) = key.parse::<u32>().ok() else { continue; };
                if let (Some(item), Some(text)) = (self.checklist.iter_mut().find(|item| item.id == id), value.as_str()) {
                    item.note = excerpt(text, 160);
                    changed += 1;
                }
            }
        }
        if let Some(additions) = args.get("add").and_then(Value::as_array) {
            for text in additions.iter().filter_map(Value::as_str).map(str::trim).filter(|text| !text.is_empty()) {
                if self.checklist.len() >= 12 { return Err("The checklist is limited to 12 items; drop or merge items first".into()); }
                let id = self.checklist.iter().map(|item| item.id).max().unwrap_or(0) + 1;
                self.checklist.push(ChecklistItem { id, text: excerpt(text, 200), status: "open".into(), note: String::new() });
                changed += 1;
            }
        }
        if changed == 0 { return Err("No checklist change was given. Use check, uncheck, add, edit, drop or note.".into()); }
        Ok(self.render_checklist())
    }

    /// Each entry's `durationMs` is the time that step took: it is filled in when the next step
    /// begins, so the final entry of a turn has none.
    pub fn record_reasoning(&mut self, text: &str) {
        let now = (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
        if let Some(previous) = self.reasoning_log.last_mut() {
            if let Some(started) = previous["ts"].as_i64() {
                previous["durationMs"] = serde_json::json!((now - started).max(0));
            }
        }
        self.reasoning_log.push(serde_json::json!({"ts":now,"text":excerpt(text,1000)}));
        let overflow=self.reasoning_log.len().saturating_sub(80);
        self.reasoning_log.drain(..overflow);
    }

    pub fn plan(&mut self, items: Vec<PlanItem>, parent_id: Option<u32>) -> Result<(), String> {
        if items.is_empty() || items.len() > 12 {
            return Err("Plan 1-12 small steps at a time. Refine a step to add another layer.".into());
        }
        if self.steps.len() + items.len() > 256 {
            return Err("Task reached 256 steps; checkpoint and continue as a new task.".into());
        }
        if items.iter().any(|item| item.title.trim().is_empty() || item.acceptance.trim().is_empty()) {
            return Err("Every step needs a title and a concrete acceptance criterion.".into());
        }
        if let Some(parent) = parent_id {
            if !self.steps.iter().any(|step| step.id == parent && step.status == StepStatus::Pending) {
                return Err("Only an unfinished step can be refined.".into());
            }
        } else if !self.steps.is_empty() {
            // Sprint 3C-5e: Bypass "A plan already exists" gate on Autopilot/native-direct runs
            // so the model can re-plan without stalling when real tool calls have succeeded.
            if !self.autopilot {
                return Err("A plan already exists. Refine unfinished steps instead of discarding progress.".into());
            }
        }
        let mut next_id = self.steps.iter().map(|step| step.id).max().unwrap_or(0) + 1;
        for item in items {
            self.steps.push(TaskStep {
                id: next_id, parent_id, title: excerpt(&item.title, 240),
                acceptance: excerpt(&item.acceptance, 800), requires_evidence: item.requires_evidence,
                status: StepStatus::Pending, notes: String::new(), evidence: Vec::new(),
            });
            next_id += 1;
        }
        Ok(())
    }

    pub fn observe(&mut self, tool: &str, ok: bool, read_only: bool, side_effect_attempted: bool, summary: &str) -> u64 {
        let id = self.observations.last().map(|entry| entry.id + 1).unwrap_or(1);
        self.observations.push(Observation {
            id, tool: tool.to_string(), ok, read_only, scope: "task".into(), summary: excerpt(summary, 1200),
        });
        if side_effect_attempted { self.pending_writes.push(id); }
        self.actions_since_review += 1;
        id
    }

    pub fn checkpoint(&mut self, step_id: u32, summary: &str, evidence: &[u64]) -> Result<(), String> {
        let Some(step) = self.steps.iter().find(|step| step.id == step_id) else {
            return Err("Unknown step id; read the task state and use its ids.".into());
        };
        if step.status == StepStatus::Complete {
            return Err("Step already complete; work on an unfinished step.".into());
        }
        if summary.trim().is_empty() {
            return Err("A checkpoint needs a concise outcome, not hidden reasoning.".into());
        }
        if self.steps.iter().any(|child| child.parent_id == Some(step_id) && child.status != StepStatus::Complete) {
            return Err("Complete the child steps before their parent.".into());
        }
        // Sprint 3C-5e: On Autopilot/native-direct runs, auto-attach recent successful observation
        // IDs as evidence when the model checkpoints without providing them, instead of rejecting.
        let mut effective_evidence = evidence.to_vec();
        if self.autopilot && (effective_evidence.is_empty() || !effective_evidence.iter().all(|id| self.observations.iter().any(|entry| entry.id == *id && entry.ok))) {
            let ok_ids: Vec<u64> = self.observations.iter().filter(|obs| obs.ok).map(|obs| obs.id).collect();
            if !ok_ids.is_empty() {
                effective_evidence = ok_ids.into_iter().rev().take(5).rev().collect();
            }
        }
        let valid = effective_evidence.iter().all(|id| self.observations.iter().any(|entry| entry.id == *id && entry.ok));
        if !valid || (step.requires_evidence && effective_evidence.is_empty()) {
            // Only reject on non-autopilot runs; autopilot auto-attaches evidence above.
            if !self.autopilot {
                return Err("Completion requires ids from successful tool observations; never invent evidence.".into());
            }
        }
        if !self.autopilot {
            for write_id in &self.pending_writes {
                let Some(write) = self.observations.iter().find(|entry|entry.id==*write_id) else {return Err("Missing mutation evidence".into());};
                let verified = effective_evidence.iter().any(|id| self.observations.iter().any(|entry| {
                    entry.id == *id && entry.id > *write_id && entry.ok && entry.read_only && entry.scope==write.scope
                }));
                if !verified {return Err("Read back the changed resource scope after each mutation before checkpointing.".into());}
            }
        }
        self.pending_writes.clear();
        let step = self.steps.iter_mut().find(|step| step.id == step_id).unwrap();
        step.status = StepStatus::Complete;
        step.notes = excerpt(summary, 1200);
        step.evidence = effective_evidence;
        Ok(())
    }

    pub fn review_due(&self, budget: &ModelBudget) -> bool {
        self.actions_since_review >= budget.review_interval
    }

    pub fn review(&mut self, summary: &str) -> Result<(), String> {
        if summary.trim().is_empty() { return Err("Review must record progress, remaining gaps, and the next adjustment.".into()); }
        self.review = excerpt(summary, 2000);
        self.actions_since_review = 0;
        // Record the highest successful observation ID present at review time so the executor
        // can suppress a second "Progress review" until a NEW ok==true observation arrives.
        self.last_reviewed_ok_obs_id = self.observations.iter().filter(|obs| obs.ok).map(|obs| obs.id).max();
        Ok(())
    }

    /// True when at least one successful (`ok == true`) observation has been recorded since
    /// the last review (or since the beginning of the task when no review has been recorded).
    /// This is the gate the executor uses to avoid back-to-back redundant reviews.
    pub fn has_new_successful_evidence_since_review(&self) -> bool {
        match self.last_reviewed_ok_obs_id {
            None => self.observations.iter().any(|obs| obs.ok),
            Some(last_id) => self.observations.iter().any(|obs| obs.ok && obs.id > last_id),
        }
    }

    pub fn finish(&mut self, message: &str, tier1_fast_path: bool) -> Result<(), String> {
        if message.trim().is_empty() { return Err("Final answer cannot be empty.".into()); }
        self.completion_ready(tier1_fast_path)?;
        for step in self.steps.iter_mut().filter(|step| step.status == StepStatus::Pending && !step.requires_evidence) {
            step.status = StepStatus::Complete;
            step.notes = "Delivered in the final response.".into();
        }
        self.status = TaskStatus::Completed;
        self.last_message = message.to_string();
        Ok(())
    }

    pub fn completion_ready(&self, tier1_fast_path: bool) -> Result<(), String> {
        // Tier 1 fast-path: a single concrete tool/action request that already succeeded does not
        // need a full multi-step plan, review, or checkpoint cycle to finish. Tier 2/3 retain gates.
        // Sprint 3C-5e: Autopilot also bypasses these gates when successful tool observations exist,
        // preventing the 9-minute iris-capsule loop from stalling on manual checkpoint forms.
        if !tier1_fast_path && !self.autopilot {
            if self.steps.iter().any(|step| step.requires_evidence && step.status != StepStatus::Complete) {
                return Err("Unfinished steps remain. Continue, refine them, or pause with a precise blocker.".into());
            }
            if !self.pending_writes.is_empty() {
                return Err("Changes have not been read back and checkpointed; verify before finishing.".into());
            }
            if self.steps.iter().any(|step| step.requires_evidence) && (self.review.is_empty() || self.actions_since_review > 0) {
                return Err("Review the completed plan against the original goal before finishing.".into());
            }
        }
        // Sprint 3C-5e: On autopilot runs, allow finish when at least one successful observation
        // exists (the model reported verified results or a genuine blocker).
        if self.autopilot && !tier1_fast_path {
            if !self.observations.iter().any(|obs| obs.ok) && self.steps.iter().any(|step| step.requires_evidence && step.status != StepStatus::Complete) {
                return Err("Unfinished steps remain. Continue, refine them, or pause with a precise blocker.".into());
            }
        }
        Ok(())
    }

    pub fn current_step(&self) -> Option<&TaskStep> {
        self.steps.iter().find(|step| step.status == StepStatus::Pending && !self.steps.iter().any(|child| {
            child.parent_id == Some(step.id) && child.status == StepStatus::Pending
        }))
    }

    pub fn compact_context(&self, max_chars: usize) -> String {
        let pending: Vec<_> = self.steps.iter().filter(|step| step.status == StepStatus::Pending).take(12).collect();
        let completed = self.steps.iter().filter(|step| step.status == StepStatus::Complete).count();
        let recent: Vec<_> = self.observations.iter().rev().take(3).collect();
        let value = serde_json::json!({
            "taskId": self.id, "completedSteps": completed, "totalSteps": self.steps.len(),
            "currentStep": self.current_step(), "pendingSteps": pending,
            "lastReview": self.review, "pendingWrites": self.pending_writes,
            "recentObservations": recent
        });
        excerpt(&value.to_string(), max_chars)
    }
}

pub fn excerpt(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars { return text.to_string(); }
    if max_chars < 80 { return text.chars().take(max_chars).collect(); }
    let marker = "\n[truncated; read the stored evidence for more]\n";
    let room = max_chars.saturating_sub(marker.chars().count());
    let head: String = text.chars().take(room * 3 / 4).collect();
    let tail: String = text.chars().rev().take(room - room * 3 / 4).collect::<Vec<_>>().into_iter().rev().collect();
    format!("{head}{marker}{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_tokens_never_starve_input_budget_on_small_context_fallback() {
        let budget = ModelBudget::for_capacity(32, 7.0, 4096);
        assert!(budget.output_tokens <= 2048, "got output_tokens={}", budget.output_tokens);
        assert!(budget.input_char_budget() >= 3000, "got input_char_budget={}", budget.input_char_budget());
        let high_ram = ModelBudget::for_capacity(64, 7.0, 4096);
        assert!(high_ram.output_tokens <= 2048, "got output_tokens={}", high_ram.output_tokens);
        assert!(high_ram.input_char_budget() >= 3000, "got input_char_budget={}", high_ram.input_char_budget());
    }

    #[test]
    fn checklist_can_be_checked_added_edited_and_dropped() {
        let mut task = AgentTask::new("t".into(), 1, None, "goal".into(), "m".into());
        task.set_checklist(&["weather in Durham".into(), "weather in Honolulu".into()]);
        assert_eq!(task.open_checklist().len(), 2);
        task.apply_checklist_update(&serde_json::json!({"check":[1],"add":["compare the two"],"edit":[{"id":2,"text":"current weather in Honolulu, HI"}]})).unwrap();
        assert_eq!(task.checklist[0].status, "done");
        assert_eq!(task.checklist[1].text, "current weather in Honolulu, HI");
        assert_eq!(task.checklist[2].id, 3);
        task.apply_checklist_update(&serde_json::json!({"drop":[3]})).unwrap();
        assert_eq!(task.open_checklist().len(), 1);
        assert!(task.render_checklist().contains("[x] 1."));
        assert!(task.apply_checklist_update(&serde_json::json!({"check":[9]})).is_err());
        assert!(task.apply_checklist_update(&serde_json::json!({})).is_err());
    }

    #[test]
    fn reasoning_log_is_bounded_and_older_task_files_remain_readable() {
        let mut task=AgentTask::new("log".into(),1,None,"Goal".into(),"model".into());
        for index in 0..100 {task.record_reasoning(&format!("Observed step {index}"));}
        assert_eq!(task.reasoning_log.len(),80);
        assert_eq!(task.reasoning_log.last().unwrap()["text"],"Observed step 99");
        let mut legacy=serde_json::to_value(&task).unwrap();
        legacy.as_object_mut().unwrap().remove("reasoningLog");
        assert!(serde_json::from_value::<AgentTask>(legacy).unwrap().reasoning_log.is_empty());
    }

    #[test]
    fn each_reasoning_step_records_its_own_duration_when_the_next_begins() {
        let mut task=AgentTask::new("t".into(),1,None,"goal".into(),"m".into());
        task.record_reasoning("Loading the model");
        std::thread::sleep(std::time::Duration::from_millis(30));
        task.record_reasoning("Assessing the request");
        let first=&task.reasoning_log[0];
        assert!(first["durationMs"].as_i64().unwrap()>=25, "{first}");
        assert!(task.reasoning_log[1].get("durationMs").is_none(), "the in-progress step has no duration yet");
        assert!(task.reasoning_log[1]["ts"].as_i64().unwrap()%1000!=0 || first["ts"].as_i64().unwrap()%1000!=0, "timestamps carry milliseconds");
    }

    #[test]
    fn persistence_modes_expand_work_not_context_or_permissions() {
        let mut balanced=ModelBudget::for_capacity(16,7.0,8192);
        let mut testing=balanced.clone();
        balanced.apply_persistence_mode("balanced");testing.apply_persistence_mode("testing");
        assert!(testing.max_actions>balanced.max_actions);
        assert_eq!(testing.context_tokens,balanced.context_tokens);
        assert!(testing.max_actions<=192);
    }

    #[test]
    fn research_capacity_scales_without_forcing_a_search_count() {
        let local = ResearchBudget::for_capacity(7.0, 8192, 8);
        let large = ResearchBudget::for_capacity(70.0, 32768, 32);
        assert!(local.suggested_sources < large.suggested_sources);
        assert!(local.max_searches < large.max_searches);
        assert!(large.max_reads <= 30);
        assert!(local.max_reads > local.suggested_sources);
    }

    #[test]
    fn research_capacity_respects_context_and_memory_pressure() {
        let constrained = ResearchBudget::for_capacity(70.0, 4096, 1);
        assert_eq!(constrained.suggested_sources, 2);
        assert!(constrained.notebook_chars <= 2048);
        assert_eq!(ResearchBudget::for_capacity(70.0, 2048, 64).suggested_sources, 2);
    }

    fn task() -> AgentTask { AgentTask::new("test".into(), 1, None, "Design and verify a scene".into(), "local".into()) }
    fn step() -> PlanItem { PlanItem { title: "Inspect".into(), acceptance: "All paths accounted for".into(), requires_evidence: true } }

    #[test]
    fn larger_model_on_sixteen_gib_gets_smaller_context_and_more_time() {
        let small = ModelBudget::for_capacity(16, 7.0, 32768);
        let large = ModelBudget::for_capacity(16, 13.0, 32768);
        assert!(large.context_tokens < small.context_tokens);
        assert!(large.request_timeout_secs > small.request_timeout_secs);
        assert!(large.max_actions >= small.max_actions);
    }

    #[test]
    fn budgets_respect_model_context() {
        assert_eq!(ModelBudget::for_capacity(64, 32.0, 4096).context_tokens, 4096);
        assert!(ModelBudget::for_capacity(8, 3.0, 2048).input_char_budget() > 0);
    }

    #[test]
    fn context_ceiling_scales_with_ram_tiers() {
        // 64 GiB Apple Silicon: up to 128K context with an 8192-token output budget
        // (Step 1.3b: raised so reasoning models do not hit premature length limits).
        let ultra = ModelBudget::for_capacity(64, 35.0, 262144);
        assert_eq!(ultra.context_tokens, 131072);
        assert_eq!(ultra.output_tokens, 8192);
        // 32 GiB: up to 32K context with a 4096-token output budget.
        let pro = ModelBudget::for_capacity(32, 14.0, 131072);
        assert_eq!(pro.context_tokens, 32768);
        assert_eq!(pro.output_tokens, 4096);
        // 16 GiB keeps the conservative 8192 ceiling.
        let balanced = ModelBudget::for_capacity(16, 7.0, 131072);
        assert_eq!(balanced.context_tokens, 8192);
        // 8 GiB stays constrained at 4096.
        let low = ModelBudget::for_capacity(8, 3.0, 131072);
        assert_eq!(low.context_tokens, 4096);
        assert!(low.output_tokens <= 1024);
    }

    #[test]
    fn high_ram_budgets_still_respect_smaller_model_context() {
        // A model with a 16K window on a 64 GiB machine must not be pushed past its window.
        let capped = ModelBudget::for_capacity(64, 7.0, 16384);
        assert_eq!(capped.context_tokens, 16384);
        assert!(capped.input_char_budget() > 0);
    }

    #[test]
    fn configured_context_raises_98k_budget_with_large_output() {
        let budget = ModelBudget::for_capacity(16, 7.0, 8192)
            .with_configured_context(98_304);
        assert_eq!(budget.context_tokens, 98_304);
        assert!(budget.output_tokens >= 8192);
    }

    #[test]
    fn configured_context_ignores_tiny_values() {
        let base = ModelBudget::for_capacity(16, 7.0, 8192);
        let zero = base.clone().with_configured_context(0);
        let tiny = base.clone().with_configured_context(512);
        assert_eq!(zero.context_tokens, base.context_tokens);
        assert_eq!(tiny.context_tokens, base.context_tokens);
        assert_eq!(zero.output_tokens, base.output_tokens);
        assert_eq!(tiny.output_tokens, base.output_tokens);
    }

    #[test]
    fn cannot_replace_a_live_plan() {
        let mut state = task();
        state.plan(vec![step()], None).unwrap();
        assert!(state.plan(vec![step()], None).is_err());
        assert!(state.finish("Done", false).is_err());
    }

    #[test]
    fn refined_work_must_complete_before_parent() {
        let mut state = task();
        state.plan(vec![step()], None).unwrap();
        state.plan(vec![step()], Some(1)).unwrap();
        assert_eq!(state.current_step().unwrap().id, 2);
        let evidence = state.observe("list", true, true, false, "six scenes, complete inventory");
        assert!(state.checkpoint(1, "Done", &[evidence]).is_err());
        state.checkpoint(2, "Enumerated all pages", &[evidence]).unwrap();
        state.checkpoint(1, "Verified six scenes", &[evidence]).unwrap();
        assert!(state.finish("Six scenes", false).is_err());
        state.review("Goal met; inventory covered all pages").unwrap();
        state.finish("Six scenes", false).unwrap();
    }

    #[test]
    fn mutation_requires_later_readback_not_search_before_write() {
        let mut state = task();
        state.plan(vec![step()], None).unwrap();
        let before = state.observe("read", true, true, false, "before");
        let write = state.observe("write", true, false, true, "saved");
        assert!(state.checkpoint(1, "Saved", &[before, write]).is_err());
        let after = state.observe("read", true, true, false, "after");
        state.checkpoint(1, "Read back changed scene", &[write, after]).unwrap();
    }

    #[test]
    fn fabricated_or_failed_evidence_cannot_complete_work() {
        let mut state = task();
        state.plan(vec![step()], None).unwrap();
        let failure = state.observe("read", false, true, false, "transport error");
        assert!(state.checkpoint(1, "Done", &[99]).is_err());
        assert!(state.checkpoint(1, "Done", &[failure]).is_err());
        assert!(state.checkpoint(1, "Done", &[]).is_err());
    }

    #[test]
    fn failed_mutation_also_requires_readback() {
        let mut state = task();
        state.observe("write", false, false, true, "transport lost; outcome unknown");
        assert!(state.finish("Everything worked", false).is_err());
    }

    #[test]
    fn unrelated_tool_success_cannot_verify_a_mutation() {
        let mut state=task();
        state.plan(vec![step()],None).unwrap();
        state.observe("write",true,false,true,"saved");
        state.observations.last_mut().unwrap().scope="repo:project".into();
        let unrelated=state.observe("web",true,true,false,"search results");
        state.observations.last_mut().unwrap().scope="web".into();
        assert!(state.checkpoint(1,"Verified",&[unrelated]).is_err());
    }

    #[test]
    fn review_cadence_is_enforced_by_state() {
        let mut state = task();
        let budget = ModelBudget::for_capacity(16, 7.0, 8192);
        for _ in 0..budget.review_interval { state.observe("read", true, true, false, "evidence"); }
        assert!(state.review_due(&budget));
        state.review("Need a broader query; previous results were partial").unwrap();
        assert!(!state.review_due(&budget));
    }

    #[test]
    fn simple_answers_do_not_require_a_plan() {
        task().finish("Hello", false).unwrap();
    }

    #[test]
    fn reasoning_only_plans_finish_with_the_answer_without_external_checkpoints() {
        let mut state = task();
        state.plan(vec![PlanItem { title:"Draft a scene".into(), acceptance:"A playable opening".into(), requires_evidence:false }],None).unwrap();
        state.finish("The observatory lights up. What do you do?", false).unwrap();
    }

    #[test]
    fn progress_review_cap_blocks_second_review_without_new_ok_observation() {
        // Regression: the previous implementation searched task.observations for "Progress review:"
        // text, but reviews are logged via record_reasoning (reasoning_log), NOT as observations.
        // The new implementation tracks last_reviewed_ok_obs_id and only allows a second review
        // when a NEW ok==true observation has arrived since the last review.
        let mut state = task();
        let _budget = ModelBudget::for_capacity(16, 7.0, 8192);

        // Record one successful observation.
        let obs_id_1 = state.observe("read_web_page", true, true, false, "Source evidence");
        assert_eq!(obs_id_1, 1);

        // First review should be allowed (no prior review, has new evidence).
        assert!(state.has_new_successful_evidence_since_review());
        state.review("First progress summary").unwrap();
        assert_eq!(state.last_reviewed_ok_obs_id, Some(1));

        // Second review should be BLOCKED: no new ok==true observation since last review.
        assert!(!state.has_new_successful_evidence_since_review());

        // Record a FAILED observation only — does NOT unlock a second review.
        let obs_id_2 = state.observe("read_web_page", false, true, false, "Failed fetch");
        assert_eq!(obs_id_2, 2);
        assert!(!state.has_new_successful_evidence_since_review());

        // Record a NEW successful observation — NOW a second review is allowed.
        let obs_id_3 = state.observe("read_web_page", true, true, false, "New evidence");
        assert_eq!(obs_id_3, 3);
        assert!(state.has_new_successful_evidence_since_review());

        // Second review succeeds and updates the watermark.
        state.review("Second progress summary").unwrap();
        assert_eq!(state.last_reviewed_ok_obs_id, Some(3));

        // Third review blocked again until another new ok observation.
        assert!(!state.has_new_successful_evidence_since_review());
    }

    #[test]
    fn tier1_fast_path_suppresses_review_and_checklist_gates() {
        // Tier 1 fast-path: completion_ready skips unfinished-steps gate when tier1_fast_path=true.
        // This test verifies the gating logic that the executor uses to suppress Progress review
        // and checklist loops for Tier 1 prompts while retaining them for Tier 2/3.
        let mut state = task();
        state.plan(vec![PlanItem {
            title: "Inspect".into(),
            acceptance: "All paths accounted for".into(),
            requires_evidence: true,
        }], None).unwrap();

        // Tier 2/3 (tier1_fast_path=false): completion_ready enforces unfinished steps.
        assert!(state.completion_ready(false).is_err());

        // Tier 1 (tier1_fast_path=true): completion_ready skips the gate.
        assert!(state.completion_ready(true).is_ok());

        // Note: requires_plan tests are in agent_executor.rs test module where agent_tools is accessible.
        // Here we only test the completion_ready gating logic which is the core of tier1_fast_path.
    }

    #[test]
    fn conversational_replies_finish_without_action_wrappers() {
        for response in ["I'm Iris, your local AI assistant.", "The tavern door opens. What do you do?", r#"{"character":"wizard"}"#] {
            let AgentAction::Finish { message } = AgentAction::from_response(response).unwrap() else { panic!("Expected a conversational reply"); };
            let mut state = task();
            state.finish(&message, false).unwrap();
            assert_eq!(state.status, TaskStatus::Completed);
            assert_eq!(state.last_message, response);
            assert!(state.steps.is_empty());
        }
    }

    #[test]
    fn conversational_replies_preserve_structured_action_validation() {
        assert!(matches!(AgentAction::from_response("```json\n{\"action\":\"tool\",\"tool\":\"list_project_tools\",\"arguments\":{}}\n```").unwrap(), AgentAction::Tool { .. }));
        assert!(AgentAction::from_response(r#"{"action":"tool","tool":"write"}"#).is_err());
        assert!(AgentAction::from_response(r#"{"action":"unknown"}"#).is_err());
        assert!(AgentAction::from_response(r#"{"action":"tool""#).is_err());
        assert!(AgentAction::from_response("  ").is_err());
    }

    #[test]
    fn narrated_tool_requests_are_not_accepted_as_answers() {
        assert!(AgentAction::from_response("Let me search.\n{\"action\":\"tool\",\"tool\":\"wikipedia_search\",\"arguments\":{}}\nThis will find it.").is_err());
        assert!(AgentAction::from_response("Ordinary code: `const options = {color: 'blue'}`").is_ok());
    }

    #[test]
    fn conversational_replies_ignore_predicted_results_after_a_tool_request() {
        let response = "{\"action\":\"tool\",\"tool\":\"perform_arithmetic\",\"arguments\":{}}\n{\"result\":703}";
        let AgentAction::Tool {tool,arguments} = AgentAction::from_response(response).unwrap() else {panic!("Only the first action should execute");};
        assert_eq!(tool,"perform_arithmetic");
        assert_eq!(arguments,serde_json::json!({}));
    }

    #[test]
    fn action_protocol_does_not_depend_on_native_tool_support() {
        assert!(matches!(AgentAction::parse(r#"{"action":"tool","tool":"list_project_tools","arguments":{}}"#).unwrap(), AgentAction::Tool { .. }));
        assert!(AgentAction::parse("I will use a tool").is_err());
        assert!(AgentAction::parse(r#"{"action":"unknown"}"#).is_err());
    }

    #[test]
    fn state_roundtrips_without_losing_evidence() {
        let mut state = task();
        state.plan(vec![step()], None).unwrap();
        state.observe("read", true, true, false, "result");
        let saved = serde_json::to_string(&state).unwrap();
        let restored: AgentTask = serde_json::from_str(&saved).unwrap();
        assert_eq!(restored.steps[0].id, 1);
        assert_eq!(restored.observations[0].id, 1);
    }

    #[test]
    fn excerpt_preserves_unicode_and_marks_partial_results() {
        let text = "\u{1f3e0}".repeat(400);
        let shortened = excerpt(&text, 120);
        assert!(shortened.chars().count() <= 120);
        assert!(shortened.contains("truncated"));
        assert_eq!(excerpt("complete", 120), "complete");
    }
}
