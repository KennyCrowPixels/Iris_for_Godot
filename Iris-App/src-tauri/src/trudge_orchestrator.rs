#![allow(dead_code)]
// Wired into agent_executor.rs in Phase C

use serde::{Deserialize, Serialize};

/// High-level phase of the multi-phase "trudge" state machine.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum OrchestratorPhase {
    /// Read-only: analyze the project and produce a blueprint / milestone list.
    Architect,
    /// Implement exactly the current milestone, nothing else.
    Builder,
    /// Adversarial behavioral test + visual check of completed work.
    Reviewer,
    /// Stage-2 loop recovery: fresh context, optionally with web research first.
    ResearcherPivot,
    /// All milestones done and review passed.
    Done,
    /// Review cycles or pivots exhausted; human intervention required.
    Blocked,
}

/// A single unit of work produced by the Architect phase.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Milestone {
    pub id: u32,
    pub title: String,
    pub acceptance: Vec<String>,
    pub target_files: Vec<String>,
    pub completed: bool,
}

/// Clean-slate handoff "backpack": everything a fresh 0%-context pass needs to
/// resume work without carrying conversation history.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct StepBackpack {
    pub goal: String,
    pub phase: OrchestratorPhase,
    pub milestone_index: usize,
    pub total_milestones: usize,
    pub current_milestone: Option<Milestone>,
    pub project_map_slice: String,
    pub verified_files_on_disk: Vec<String>,
    pub banned_dead_ends: Vec<String>,
    pub irisweb_lessons: Vec<String>,
    pub review_defects: Vec<String>,
    pub pivot_count: u8,
    pub max_pivots: u8,
    pub review_cycle: u8,
    pub max_review_cycles: u8,
}

impl StepBackpack {
    pub fn new(goal: String) -> Self {
        Self {
            goal,
            phase: OrchestratorPhase::Architect,
            milestone_index: 0,
            total_milestones: 0,
            current_milestone: None,
            project_map_slice: String::new(),
            verified_files_on_disk: Vec::new(),
            banned_dead_ends: Vec::new(),
            irisweb_lessons: Vec::new(),
            review_defects: Vec::new(),
            pivot_count: 0,
            max_pivots: 2,
            review_cycle: 0,
            max_review_cycles: 3,
        }
    }

    /// Render a compact UTF-8-safe briefing for a fresh context pass,
    /// strictly stating the current phase rules.
    pub fn render_backpack_system_prompt(&self, max_chars: usize) -> String {
        let mut out = String::new();
        out.push_str("IRIS TRUDGE BACKPACK (clean-slate resume)\n");
        out.push_str(&format!("GOAL: {}\n", self.goal));
        out.push_str(&format!(
            "PHASE: {:?} | milestone {}/{} | review cycle {}/{} | pivots {}/{}\n",
            self.phase,
            self.milestone_index + 1,
            self.total_milestones.max(1),
            self.review_cycle,
            self.max_review_cycles,
            self.pivot_count,
            self.max_pivots
        ));

        out.push_str("PHASE RULES:\n");
        match self.phase {
            OrchestratorPhase::Architect => {
                out.push_str("- Architect: READ-ONLY. Analyze the project and produce a blueprint and milestone list. Do NOT modify files.\n");
            }
            OrchestratorPhase::Builder => {
                out.push_str("- Builder: implement ONLY the current milestone. Do not touch out-of-scope files.\n");
            }
            OrchestratorPhase::Reviewer => {
                out.push_str("- Reviewer: adversarial behavioral test + visual check of completed work. Report concrete defects.\n");
            }
            OrchestratorPhase::ResearcherPivot => {
                out.push_str("- ResearcherPivot: fresh context. Research the dead end, then resume the current milestone from scratch.\n");
            }
            OrchestratorPhase::Done => {
                out.push_str("- Done: all milestones verified. Summarize and stop.\n");
            }
            OrchestratorPhase::Blocked => {
                out.push_str("- Blocked: cycles exhausted. Summarize what failed and ask for human guidance.\n");
            }
        }

        if let Some(m) = &self.current_milestone {
            out.push_str(&format!(
                "CURRENT MILESTONE: #{} {}\n",
                m.id, m.title
            ));
            if !m.acceptance.is_empty() {
                out.push_str(&format!("ACCEPTANCE: {}\n", m.acceptance.join("; ")));
            }
            if !m.target_files.is_empty() {
                out.push_str(&format!("TARGET FILES: {}\n", m.target_files.join(", ")));
            }
        }
        if !self.project_map_slice.is_empty() {
            out.push_str(&format!("PROJECT MAP: {}\n", self.project_map_slice));
        }
        if !self.verified_files_on_disk.is_empty() {
            out.push_str(&format!(
                "VERIFIED ON DISK: {}\n",
                self.verified_files_on_disk.join(", ")
            ));
        }
        if !self.banned_dead_ends.is_empty() {
            out.push_str(&format!(
                "BANNED DEAD ENDS (do not retry): {}\n",
                self.banned_dead_ends.join(" | ")
            ));
        }
        if !self.irisweb_lessons.is_empty() {
            out.push_str(&format!(
                "IRISWEB LESSONS: {}\n",
                self.irisweb_lessons.join(" | ")
            ));
        }
        if !self.review_defects.is_empty() {
            out.push_str(&format!(
                "OPEN REVIEW DEFECTS (fix these): {}\n",
                self.review_defects.join(" | ")
            ));
        }

        truncate_utf8(&out, max_chars)
    }
}

/// UTF-8-safe truncation: never cuts a multi-byte character in half.
fn truncate_utf8(s: &str, max_chars: usize) -> String {
    if s.len() <= max_chars {
        return s.to_string();
    }
    let mut end = max_chars.min(s.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// Orchestrator state machine driving Architect -> Builder -> Reviewer -> Done
/// with Stage-2 clean-slate pivot recovery.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrudgeOrchestrator {
    pub backpack: StepBackpack,
    milestones: Vec<Milestone>,
}

impl TrudgeOrchestrator {
    pub fn new(goal: String, milestones: Vec<Milestone>) -> Self {
        let total = milestones.len();
        let phase = if milestones.is_empty() {
            OrchestratorPhase::Architect
        } else {
            OrchestratorPhase::Builder
        };
        let current_milestone = if phase == OrchestratorPhase::Builder {
            milestones.first().cloned()
        } else {
            None
        };
        Self {
            backpack: StepBackpack {
                goal,
                phase,
                milestone_index: 0,
                total_milestones: total,
                current_milestone,
                ..StepBackpack::new(String::new())
            },
            milestones,
        }
    }

    /// Architect finished: adopt the produced milestone list and start Builder at milestone 0.
    pub fn complete_architect(&mut self, milestones: Vec<Milestone>) {
        self.total_milestones_set(milestones.len());
        self.milestones = milestones;
        self.backpack.phase = OrchestratorPhase::Builder;
        self.backpack.milestone_index = 0;
        self.backpack.current_milestone = self.milestones.first().cloned();
    }

    fn total_milestones_set(&mut self, n: usize) {
        self.backpack.total_milestones = n;
    }

    /// Mark the current milestone done; advance to the next Builder milestone,
    /// or transition to Reviewer when all milestones are complete.
    pub fn complete_current_milestone(&mut self) {
        if let Some(idx) = self
            .milestones
            .iter()
            .position(|m| self.backpack.current_milestone.as_ref().map_or(false, |c| c.id == m.id))
        {
            self.milestones[idx].completed = true;
        }
        self.backpack.milestone_index += 1;
        if self.backpack.milestone_index < self.milestones.len() {
            self.backpack.phase = OrchestratorPhase::Builder;
            self.backpack.current_milestone = Some(self.milestones[self.backpack.milestone_index].clone());
        } else {
            self.backpack.phase = OrchestratorPhase::Reviewer;
            self.backpack.current_milestone = None;
        }
    }

    /// Record the Reviewer verdict. Pass -> Done. Defects with review budget
    /// remaining -> targeted Builder fix pass. Otherwise -> Blocked.
    pub fn record_review_outcome(&mut self, passed: bool, defects: Vec<String>) -> OrchestratorPhase {
        if passed {
            self.backpack.phase = OrchestratorPhase::Done;
            self.backpack.review_defects.clear();
            return OrchestratorPhase::Done;
        }
        if self.backpack.review_cycle < self.backpack.max_review_cycles {
            self.backpack.review_cycle += 1;
            self.backpack.review_defects = defects;
            // Targeted fix pass: return to the last milestone for repair.
            self.backpack.phase = OrchestratorPhase::Builder;
            if !self.milestones.is_empty() {
                self.backpack.milestone_index = self.milestones.len() - 1;
                self.backpack.current_milestone = self.milestones.last().cloned();
            }
            return OrchestratorPhase::Builder;
        }
        self.backpack.review_defects = defects;
        self.backpack.phase = OrchestratorPhase::Blocked;
        OrchestratorPhase::Blocked
    }

    /// Stage-2 Loop Recovery: record the dead end, increment pivot count, and
    /// return ResearcherPivot (web research first) or Builder (fresh 0% context).
    /// Blocked only once pivot_count exceeds max_pivots.
    pub fn trigger_clean_slate_pivot(&mut self, dead_end: String, needs_web_research: bool) -> OrchestratorPhase {
        self.backpack.banned_dead_ends.push(dead_end);
        self.backpack.pivot_count += 1;
        if self.backpack.pivot_count > self.backpack.max_pivots {
            self.backpack.phase = OrchestratorPhase::Blocked;
            return OrchestratorPhase::Blocked;
        }
        let phase = if needs_web_research {
            OrchestratorPhase::ResearcherPivot
        } else {
            OrchestratorPhase::Builder
        };
        self.backpack.phase = phase.clone();
        phase
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn milestone(id: u32, title: &str) -> Milestone {
        Milestone {
            id,
            title: title.to_string(),
            acceptance: vec![format!("acceptance {}", id)],
            target_files: vec![format!("src/file{}.rs", id)],
            completed: false,
        }
    }

    #[test]
    fn happy_path_architect_to_done() {
        let mut orch = TrudgeOrchestrator::new("Ship feature X".into(), vec![]);
        assert_eq!(orch.backpack.phase, OrchestratorPhase::Architect);

        orch.complete_architect(vec![milestone(1, "M1"), milestone(2, "M2")]);
        assert_eq!(orch.backpack.phase, OrchestratorPhase::Builder);
        assert_eq!(orch.backpack.current_milestone.as_ref().unwrap().id, 1);

        orch.complete_current_milestone(); // M1 done -> M2
        assert_eq!(orch.backpack.phase, OrchestratorPhase::Builder);
        assert_eq!(orch.backpack.current_milestone.as_ref().unwrap().id, 2);

        orch.complete_current_milestone(); // M2 done -> Reviewer
        assert_eq!(orch.backpack.phase, OrchestratorPhase::Reviewer);

        let phase = orch.record_review_outcome(false, vec!["button misaligned".into()]);
        assert_eq!(phase, OrchestratorPhase::Builder);
        assert_eq!(orch.backpack.review_cycle, 1);
        assert_eq!(orch.backpack.review_defects, vec!["button misaligned".to_string()]);

        let phase = orch.record_review_outcome(true, vec![]);
        assert_eq!(phase, OrchestratorPhase::Done);
        assert_eq!(orch.backpack.phase, OrchestratorPhase::Done);
    }

    #[test]
    fn stage_two_pivots_then_blocked() {
        let mut orch = TrudgeOrchestrator::new("Ship feature X".into(), vec![milestone(1, "M1")]);

        let p1 = orch.trigger_clean_slate_pivot("cargo build loop".into(), true);
        assert_eq!(p1, OrchestratorPhase::ResearcherPivot);
        let p2 = orch.trigger_clean_slate_pivot("stale lockfile retry".into(), false);
        assert_eq!(p2, OrchestratorPhase::Builder);
        let p3 = orch.trigger_clean_slate_pivot("same dead end again".into(), false);
        assert_eq!(p3, OrchestratorPhase::Blocked);

        assert_eq!(orch.backpack.pivot_count, 3);
        assert_eq!(orch.backpack.banned_dead_ends.len(), 3);

        // Dead ends must be carried in the rendered backpack.
        let rendered = orch.backpack.render_backpack_system_prompt(4000);
        assert!(rendered.contains("cargo build loop"));
        assert!(rendered.contains("stale lockfile retry"));
    }

    #[test]
    fn render_backpack_respects_max_chars_utf8_safe() {
        let mut bp = StepBackpack::new("goal".into());
        bp.project_map_slice = "émoji-ünicode-内容".repeat(50);
        bp.banned_dead_ends.push("dead end with é".into());

        let rendered = bp.render_backpack_system_prompt(120);
        assert!(rendered.len() <= 120);
        assert!(rendered.is_char_boundary(rendered.len()));
        assert!(rendered.len() == 120 || rendered.len() < 120);
    }

    #[test]
    fn review_cycles_exhausted_blocks() {
        let mut orch = TrudgeOrchestrator::new("g".into(), vec![milestone(1, "M1")]);
        orch.complete_current_milestone(); // -> Reviewer
        let p1 = orch.record_review_outcome(false, vec!["d1".into()]);
        assert_eq!(p1, OrchestratorPhase::Builder);
        orch.complete_current_milestone(); // fix pass done -> Reviewer again
        let p2 = orch.record_review_outcome(false, vec!["d2".into()]);
        assert_eq!(p2, OrchestratorPhase::Builder);
        orch.complete_current_milestone(); // fix pass done -> Reviewer again
        let p3 = orch.record_review_outcome(false, vec!["d3".into()]);
        assert_eq!(p3, OrchestratorPhase::Builder);
        orch.complete_current_milestone(); // 3rd fix pass done -> Reviewer again
        let p4 = orch.record_review_outcome(false, vec!["d4".into()]);
        assert_eq!(p4, OrchestratorPhase::Blocked);
        assert_eq!(orch.backpack.review_cycle, 3);
    }

    #[test]
    fn new_with_milestones_starts_builder() {
        let orch = TrudgeOrchestrator::new("g".into(), vec![milestone(7, "M7")]);
        assert_eq!(orch.backpack.phase, OrchestratorPhase::Builder);
        assert_eq!(orch.backpack.current_milestone.as_ref().unwrap().id, 7);
        assert_eq!(orch.backpack.total_milestones, 1);
        assert_eq!(orch.backpack.max_pivots, 2);
        assert_eq!(orch.backpack.max_review_cycles, 3);
    }
}