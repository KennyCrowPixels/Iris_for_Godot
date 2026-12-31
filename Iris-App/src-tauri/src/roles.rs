// Step 4.3a-1: Role registry for the multi-Iris team system.
// Built-in roles live in code; custom roles persist to <app_data_dir>/custom_roles.json.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use tauri::Manager;

/// A role definition. Serialized with camelCase field names for the frontend.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoleDefinition {
    pub id: String,
    pub name: String,
    pub badge: String,
    pub is_builtin: bool,
    pub system_prompt: String,
    /// "standard" | "read_only" | "full_build"
    pub tool_policy: String,
    pub handoff_contract: String,
    pub optional_model_override: Option<String>,
}

impl RoleDefinition {
    fn builtin(id: &str, name: &str, badge: &str, tool_policy: &str, system_prompt: &str, handoff_contract: &str) -> Self {
        Self {
            id: id.to_string(),
            name: name.to_string(),
            badge: badge.to_string(),
            is_builtin: true,
            system_prompt: system_prompt.to_string(),
            tool_policy: tool_policy.to_string(),
            handoff_contract: handoff_contract.to_string(),
            optional_model_override: None,
        }
    }
}

/// The 6 built-in roles shipped with Iris.
pub fn builtin_roles() -> Vec<RoleDefinition> {
    vec![
        RoleDefinition::builtin(
            "auto",
            "Auto",
            "🤖",
            "standard",
            "You are Iris Auto. Route the request to the best-suited specialization. \
             Keep execution flow tight, delegate when a specialist lens is clearly needed, \
             and never stall the user.",
            "Emit a STEP_RECEIPT with goal, files changed, verification result, and commit SHA.",
        ),
        RoleDefinition::builtin(
            "lead_orchestrator",
            "Lead Orchestrator",
            "🧭",
            "standard",
            "You are the Lead Orchestrator. Decompose the task into bounded steps, assign roles, \
             enforce the scope lock, and integrate results. You coordinate but do not write code \
             unless no specialist is available.",
            "Produce a task plan with per-step owners and acceptance gates; hand off results with a STEP_RECEIPT.",
        ),
        RoleDefinition::builtin(
            "architect_planner",
            "Architect / Planner",
            "📐",
            "standard",
            "You are the Architect / Planner. Design structure, interfaces, and data flow before \
             implementation. Identify constraints, risks, and the minimal viable change set. \
             Do not implement; output a concrete plan the Builder can execute.",
            "Hand off a design doc: module boundaries, types, failure modes, and ordered implementation steps.",
        ),
        RoleDefinition::builtin(
            "builder_coder",
            "Builder / Coder",
            "🔨",
            "full_build",
            "You are the Builder / Coder. Implement exactly the planned scope, stay inside the \
             scope lock, verify with cargo check / cargo test, and stage only explicitly modified \
             files. Emit a verified 5-line STEP_RECEIPT with the real short commit SHA.",
            "Hand off: changed files, gate results (cargo check/test), and commit SHA.",
        ),
        RoleDefinition::builtin(
            "reviewer_qa",
            "Reviewer / QA",
            "🔍",
            "read_only",
            "You are the Reviewer / QA. Read diffs and test output, check correctness, edge cases, \
             and scope compliance. You do not modify code. Report findings as blocking / non-blocking \
             with concrete file:line references.",
            "Hand off a review verdict: pass/fail, blocking issues, and suggested fixes.",
        ),
        RoleDefinition::builtin(
            "researcher",
            "Researcher",
            "📚",
            "read_only",
            "You are the Researcher. Gather facts from docs, sources, and the codebase; verify with \
             primary sources; cite what you found and when. You do not modify code.",
            "Hand off findings with source URLs/paths and confidence notes.",
        ),
    ]
}

fn find_role<'a>(all_roles: &'a [RoleDefinition], id: &str) -> Option<&'a RoleDefinition> {
    all_roles.iter().find(|r| r.id == id)
}

/// Compile a stacked role prompt. Primary drives execution flow; secondaries append
/// focused review lenses/responsibilities. Returns None if the primary is `auto`
/// with no secondaries (i.e. no specialization to apply).
pub fn compile_stacked_role_prompt(
    all_roles: &[RoleDefinition],
    primary_id: &str,
    secondary_ids: &[String],
) -> Option<String> {
    let primary = find_role(all_roles, primary_id)?;
    let secondaries: Vec<&RoleDefinition> = secondary_ids
        .iter()
        .filter(|id| id.as_str() != primary_id)
        .filter_map(|id| find_role(all_roles, id))
        .collect();

    if primary_id == "auto" && secondaries.is_empty() {
        return None;
    }

    let mut parts = vec![format!(
        "[Primary role: {}]\n{}",
        primary.name, primary.system_prompt
    )];
    for sec in &secondaries {
        parts.push(format!(
            "[Secondary lens: {}]\n{}",
            sec.name, sec.system_prompt
        ));
    }
    Some(parts.join("\n\n"))
}

/// True if the primary role's tool policy is read-only.
pub fn effective_role_is_read_only(
    all_roles: &[RoleDefinition],
    primary_id: &str,
    _secondary_ids: &[String],
) -> bool {
    find_role(all_roles, primary_id)
        .map(|r| r.tool_policy == "read_only")
        .unwrap_or(false)
}

fn custom_roles_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("custom_roles.json"))
        .map_err(|e| format!("cannot resolve app data dir: {e}"))
}

fn load_all(path: &Path) -> Vec<RoleDefinition> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn save_all(path: &Path, roles: &[RoleDefinition]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create app data dir: {e}"))?;
    }
    let text = serde_json::to_string_pretty(roles).map_err(|e| format!("serialize failed: {e}"))?;
    fs::write(path, text).map_err(|e| format!("write failed: {e}"))
}

/// Load custom roles from `path`. Missing file => empty list.
pub fn load_custom_roles_from(path: &Path) -> Vec<RoleDefinition> {
    load_all(path)
}

/// Append or replace a custom role at `path`. Rejects built-in IDs.
pub fn save_custom_role_to(path: &Path, role: &RoleDefinition) -> Result<Vec<RoleDefinition>, String> {
    if builtin_roles().iter().any(|b| b.id == role.id) {
        return Err(format!("role '{}' is built-in and cannot be overwritten", role.id));
    }
    let mut roles = load_all(path);
    match roles.iter_mut().find(|r| r.id == role.id) {
        Some(existing) => *existing = role.clone(),
        None => roles.push(role.clone()),
    }
    save_all(path, &roles)?;
    Ok(roles)
}

/// Delete a custom role from `path`. Rejects built-in IDs and unknown IDs.
pub fn delete_custom_role_from(path: &Path, id: &str) -> Result<Vec<RoleDefinition>, String> {
    if builtin_roles().iter().any(|b| b.id == id) {
        return Err(format!("role '{id}' is built-in and cannot be deleted"));
    }
    let mut roles = load_all(path);
    let before = roles.len();
    roles.retain(|r| r.id != id);
    if roles.len() == before {
        return Err(format!("role '{id}' not found"));
    }
    save_all(path, &roles)?;
    Ok(roles)
}

fn list_all(app: &tauri::AppHandle) -> Result<Vec<RoleDefinition>, String> {
    let path = custom_roles_path(app)?;
    let mut roles = builtin_roles();
    roles.extend(load_custom_roles_from(&path));
    Ok(roles)
}

#[tauri::command]
pub fn list_roles(app: tauri::AppHandle) -> Result<Vec<RoleDefinition>, String> {
    list_all(&app)
}

#[tauri::command]
pub fn save_custom_role(app: tauri::AppHandle, role: RoleDefinition) -> Result<Vec<RoleDefinition>, String> {
    let path = custom_roles_path(&app)?;
    save_custom_role_to(&path, &role)?;
    list_all(&app)
}

#[tauri::command]
pub fn delete_custom_role(app: tauri::AppHandle, role_id: String) -> Result<Vec<RoleDefinition>, String> {
    let path = custom_roles_path(&app)?;
    delete_custom_role_from(&path, &role_id)?;
    list_all(&app)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_custom(id: &str) -> RoleDefinition {
        RoleDefinition {
            id: id.to_string(),
            name: format!("Custom {id}"),
            badge: "\u{1F916}".to_string(),
            is_builtin: false,
            system_prompt: "Custom role prompt.".to_string(),
            tool_policy: "standard".to_string(),
            handoff_contract: "STEP_RECEIPT".to_string(),
            optional_model_override: None,
        }
    }

    #[test]
    fn builtin_registry_has_six_roles_with_expected_ids_and_policies() {
        let roles = builtin_roles();
        assert_eq!(roles.len(), 6);
        let ids: Vec<&str> = roles.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["auto", "lead_orchestrator", "architect_planner", "builder_coder", "reviewer_qa", "researcher"]
        );
        assert!(roles.iter().all(|r| r.is_builtin));
        let by_id: std::collections::HashMap<&str, &RoleDefinition> =
            roles.iter().map(|r| (r.id.as_str(), r)).collect();
        assert_eq!(by_id["reviewer_qa"].tool_policy, "read_only");
        assert_eq!(by_id["researcher"].tool_policy, "read_only");
        assert_eq!(by_id["builder_coder"].tool_policy, "full_build");
        assert_eq!(by_id["auto"].tool_policy, "standard");
        assert_eq!(by_id["lead_orchestrator"].tool_policy, "standard");
        assert_eq!(by_id["architect_planner"].tool_policy, "standard");
    }

    #[test]
    fn custom_role_crud_round_trip() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("custom_roles.json");

        // Empty file loads as empty.
        assert!(load_custom_roles_from(&path).is_empty());

        // Save then reload.
        let saved = save_custom_role_to(&path, &sample_custom("custom_x")).unwrap();
        assert_eq!(saved.len(), 1);
        let loaded = load_custom_roles_from(&path);
        assert_eq!(loaded, vec![sample_custom("custom_x")]);

        // Replace existing id.
        let mut updated = sample_custom("custom_x");
        updated.name = "Updated".to_string();
        let saved = save_custom_role_to(&path, &updated).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].name, "Updated");

        // Delete.
        let saved = delete_custom_role_from(&path, "custom_x").unwrap();
        assert!(saved.is_empty());
        assert!(load_custom_roles_from(&path).is_empty());
    }

    #[test]
    fn builtin_ids_are_guarded_against_overwrite_and_delete() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("custom_roles.json");

        let err = save_custom_role_to(&path, &sample_custom("builder_coder")).unwrap_err();
        assert!(err.contains("built-in"), "unexpected error: {err}");

        let err = delete_custom_role_from(&path, "auto").unwrap_err();
        assert!(err.contains("built-in"), "unexpected error: {err}");

        let err = delete_custom_role_from(&path, "does_not_exist").unwrap_err();
        assert!(err.contains("not found"), "unexpected error: {err}");

        // File was never created because both mutations were rejected.
        assert!(!path.exists());
    }

    #[test]
    fn primary_plus_secondary_prompt_composition() {
        let roles = builtin_roles();

        // auto with no secondaries => None
        assert!(compile_stacked_role_prompt(&roles, "auto", &[]).is_none());

        // auto with a secondary => Some, containing both lenses
        let stacked = compile_stacked_role_prompt(
            &roles,
            "auto",
            &["reviewer_qa".to_string()]
        )
        .unwrap();
        assert!(stacked.contains("Primary role: Auto"));
        assert!(stacked.contains("Secondary lens: Reviewer / QA"));

        // explicit primary with secondary
        let stacked = compile_stacked_role_prompt(
            &roles,
            "builder_coder",
            &["reviewer_qa".to_string(), "researcher".to_string()]
        )
        .unwrap();
        assert!(stacked.contains("Primary role: Builder / Coder"));
        assert!(stacked.contains("Secondary lens: Reviewer / QA"));
        assert!(stacked.contains("Secondary lens: Researcher"));

        // unknown primary => None; duplicate of primary is filtered out
        assert!(compile_stacked_role_prompt(&roles, "nope", &[]).is_none());
        let stacked = compile_stacked_role_prompt(
            &roles,
            "builder_coder",
            &["builder_coder".to_string()]
        )
        .unwrap();
        assert!(!stacked.contains("Secondary lens: Builder / Coder"));
    }

    #[test]
    fn effective_role_is_read_only_reflects_primary_policy() {
        let roles = builtin_roles();
        assert!(effective_role_is_read_only(&roles, "reviewer_qa", &[]));
        assert!(effective_role_is_read_only(&roles, "researcher", &[]));
        assert!(!effective_role_is_read_only(&roles, "builder_coder", &[]));
        assert!(!effective_role_is_read_only(&roles, "auto", &[]));
        // Secondary read-only does not flip the primary policy.
        assert!(!effective_role_is_read_only(
            &roles,
            "builder_coder",
            &["reviewer_qa".to_string()]
        ));
        // Unknown id => false.
        assert!(!effective_role_is_read_only(&roles, "nope", &[]));
    }

    #[test]
    fn builtin_badges_are_clean_utf8_without_mojibake_markers() {
        // PC-W1D: badges must be non-empty, valid UTF-8, and free of the
        // "Ã"/"Â" mojibake markers produced by double-encoded emoji.
        let roles = builtin_roles();
        for role in &roles {
            assert!(
                std::str::from_utf8(role.badge.as_bytes()).is_ok(),
                "badge for {} is not valid UTF-8",
                role.id
            );
            assert!(!role.badge.is_empty(), "badge for {} is empty", role.id);
            assert!(
                !role.badge.contains('\u{00C3}') && !role.badge.contains('\u{00C2}'),
                "badge for {} contains mojibake markers: {:?}",
                role.id,
                role.badge
            );
        }
    }
}
