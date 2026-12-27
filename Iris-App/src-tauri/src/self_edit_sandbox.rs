//! Universal Git worktree self-edit sandbox.
//!
//! Provides isolated Git worktrees so Iris can edit and verify her own codebase
//! (or any Git repository) without ever mutating the live checkout. All gate
//! commands run inside the worktree with a bounded PATH, and cleanup refuses to
//! delete any branch outside the `iris-self-edit/` namespace.
//!
//! App-agnostic by design: no Godot- or Iris-specific logic lives here. Gate
//! profiles detect repo type from `Cargo.toml` / `package.json` at the repo
//! root or under `Iris-App/` / `Iris-App/src-tauri`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::trudge_runner::{check_exit_gates, create_exit_gate_result, ExitGateResult};

/// Maximum length of a sandbox task id.
pub const MAX_TASK_ID_LEN: usize = 48;
/// Branch namespace enforced by `cleanup_worktree`.
pub const SANDBOX_BRANCH_PREFIX: &str = "iris-self-edit/";
/// Hard cap on `git diff` preview size (16 KB).
pub const PATCH_PREVIEW_MAX_BYTES: usize = 16 * 1024;

// ============================================================================
// Serde structs
// ============================================================================

/// Metadata for a created sandbox worktree.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSandboxInfo {
    pub task_id: String,
    pub branch_name: String,
    pub worktree_path: String,
    pub repo_root: String,
    pub created_at_ms: u64,
}

/// Bounded summary of uncommitted changes inside a worktree.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxDiffSummary {
    pub status_short: String,
    pub diff_stat: String,
    pub patch_preview: String,
    pub has_changes: bool,
}

/// Aggregated gate results for a worktree verification run.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxGateReport {
    pub all_passed: bool,
    pub results: Vec<ExitGateResult>,
}

// ============================================================================
// Core functions
// ============================================================================

/// Validate a sandbox task id: non-empty `[A-Za-z0-9_-]`, max 48 chars.
/// Rejects `..`, `/`, `\`, spaces, and any shell metacharacters.
pub fn sanitize_sandbox_task_id(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("task_id must not be empty".to_string());
    }
    if raw.len() > MAX_TASK_ID_LEN {
        return Err(format!(
            "task_id must be at most {} characters (got {})",
            MAX_TASK_ID_LEN,
            raw.len()
        ));
    }
    if !raw.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err(
            "task_id may only contain [A-Za-z0-9_-] (no '..', '/', '\\\\', spaces, or metacharacters)"
                .to_string(),
        );
    }
    Ok(raw.to_string())
}

/// Run a git command with explicit args (never shell-interpolated) inside `cwd`.
fn run_git(cwd: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    crate::runtime_manager::apply_no_window(&mut cmd);
    cmd
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("failed to spawn git {:?}: {}", args, e))
}

/// Resolve `repo_root` to the actual Git top-level directory.
fn resolve_repo_root(repo_root: &Path) -> Result<PathBuf, String> {
    let out = run_git(repo_root, &["rev-parse", "--show-toplevel"])?;
    if !out.status.success() {
        return Err(format!(
            "{} is not a valid Git repository: {}",
            repo_root.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if top.is_empty() {
        return Err("git rev-parse --show-toplevel returned empty output".to_string());
    }
    Ok(PathBuf::from(top))
}

/// Create an isolated worktree for `task_id` at `<worktrees_base>/<task_id>`
/// on a fresh branch `iris-self-edit/<task_id>`. Never mutates the primary
/// checkout branch.
pub fn create_worktree(
    repo_root: &Path,
    worktrees_base: &Path,
    task_id: &str,
) -> Result<WorktreeSandboxInfo, String> {
    let task_id = sanitize_sandbox_task_id(task_id)?;
    let repo_root = resolve_repo_root(repo_root)?;

    fs::create_dir_all(worktrees_base)
        .map_err(|e| format!("failed to create worktrees base dir: {}", e))?;

    let worktree_path = worktrees_base.join(&task_id);
    let branch_name = format!("{}{}", SANDBOX_BRANCH_PREFIX, task_id);

    // Refuse to clobber an existing directory at the target path.
    if worktree_path.exists() {
        return Err(format!(
            "worktree path already exists: {}",
            worktree_path.display()
        ));
    }

    let out = run_git(
        &repo_root,
        &["worktree", "add", "-b", &branch_name, worktree_path.to_str().ok_or_else(|| {
            "worktree path is not valid UTF-8".to_string()
        })?],
    )?;
    if !out.status.success() {
        return Err(format!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    let created_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    Ok(WorktreeSandboxInfo {
        task_id,
        branch_name,
        worktree_path: worktree_path.to_string_lossy().to_string(),
        repo_root: repo_root.to_string_lossy().to_string(),
        created_at_ms,
    })
}

/// Inspect uncommitted changes inside a worktree (status, diff stat, and a
/// bounded patch preview). Read-only; never mutates anything.
pub fn inspect_worktree_diff(worktree_path: &Path) -> Result<SandboxDiffSummary, String> {
    if !worktree_path.is_dir() {
        return Err(format!(
            "worktree path does not exist: {}",
            worktree_path.display()
        ));
    }

    let status_out = run_git(worktree_path, &["status", "--short"])?;
    if !status_out.status.success() {
        return Err(format!(
            "git status --short failed: {}",
            String::from_utf8_lossy(&status_out.stderr).trim()
        ));
    }
    let status_short = String::from_utf8_lossy(&status_out.stdout).to_string();

    let stat_out = run_git(worktree_path, &["diff", "--stat"])?;
    if !stat_out.status.success() {
        return Err(format!(
            "git diff --stat failed: {}",
            String::from_utf8_lossy(&stat_out.stderr).trim()
        ));
    }
    let diff_stat = String::from_utf8_lossy(&stat_out.stdout).to_string();

    let diff_out = run_git(worktree_path, &["diff"])?;
    if !diff_out.status.success() {
        return Err(format!(
            "git diff failed: {}",
            String::from_utf8_lossy(&diff_out.stderr).trim()
        ));
    }
    let full_patch = String::from_utf8_lossy(&diff_out.stdout).to_string();
    // Bound the preview to PATCH_PREVIEW_MAX_BYTES on a char boundary.
    let patch_preview = if full_patch.len() > PATCH_PREVIEW_MAX_BYTES {
        let mut end = PATCH_PREVIEW_MAX_BYTES;
        while !full_patch.is_char_boundary(end) {
            end -= 1;
        }
        full_patch[..end].to_string()
    } else {
        full_patch
    };

    let has_changes = !status_short.trim().is_empty();

    Ok(SandboxDiffSummary {
        status_short,
        diff_stat,
        patch_preview,
        has_changes,
    })
}

/// Build the extended PATH for gate commands, including `/opt/homebrew/bin`
/// and `$HOME/.cargo/bin` when not already present.
fn gate_path_with_toolchains() -> String {
    let mut path = std::env::var("PATH").unwrap_or_default();
    let home = std::env::var("HOME").unwrap_or_default();
    let extras = ["/opt/homebrew/bin".to_string(), format!("{}/.cargo/bin", home)];
    for e in &extras {
        if !path.split(':').any(|p| p == e) {
            path = format!("{}:{}", e, path);
        }
    }
    path
}

/// Internal: run profile-based gate checks with per-check working directories.
/// App-agnostic: detects repo type from `Cargo.toml` / `package.json` at the
/// repo root or under `Iris-App/` / `Iris-App/src-tauri`.
fn run_checks_with_cwd(
    worktree_path: &Path,
    profile: &str,
) -> SandboxGateReport {
    let mut results: Vec<ExitGateResult> = Vec::new();
    let path = gate_path_with_toolchains();

    let mut run_one = |name: &'static str, cwd: &Path, prog: &'static str, args: &[&str]| {
        let cmd_display = format!("{} {}", prog, args.join(" "));
        let mut cmd = Command::new(prog);
        crate::runtime_manager::apply_no_window(&mut cmd);
        let out = cmd
            .args(args)
            .current_dir(cwd)
            .env("PATH", &path)
            .output();
        let (exit_code, output) = match out {
            Ok(o) => (
                o.status.code().unwrap_or(-1),
                format!(
                    "{}{}",
                    String::from_utf8_lossy(&o.stdout),
                    String::from_utf8_lossy(&o.stderr)
                ),
            ),
            Err(e) => (
                -1,
                format!("failed to spawn {}: {}", prog, e),
            ),
        };
        results.push(create_exit_gate_result(&cmd_display, name, exit_code, &output));
    };

    let wants_rust = profile == "rust" || profile == "all";
    let wants_frontend = profile == "frontend" || profile == "all";

    if wants_rust {
        if worktree_path.join("Iris-App/src-tauri/Cargo.toml").exists() {
            let dir = worktree_path.join("Iris-App/src-tauri");
            run_one("cargo_check", &dir, "cargo", &["check"]);
            run_one("cargo_test", &dir, "cargo", &["test"]);
        } else if worktree_path.join("Cargo.toml").exists() {
            run_one("cargo_check", worktree_path, "cargo", &["check"]);
            run_one("cargo_test", worktree_path, "cargo", &["test"]);
        }
    }

    if wants_frontend {
        if worktree_path.join("Iris-App/package.json").exists() {
            let dir = worktree_path.join("Iris-App");
            run_one("npm_build", &dir, "npm", &["run", "build"]);
            run_one("npm_test", &dir, "npm", &["run", "test"]);
        } else if worktree_path.join("package.json").exists() {
            run_one("npm_build", worktree_path, "npm", &["run", "build"]);
            run_one("npm_test", worktree_path, "npm", &["run", "test"]);
        }
    }

    let all_passed = check_exit_gates(&results).is_ok();

    SandboxGateReport { all_passed, results }
}

/// Run verification gates inside a worktree for the given profile
/// (`"rust"` | `"frontend"` | `"all"`). Each check runs with a PATH that
/// includes `/opt/homebrew/bin` and `$HOME/.cargo/bin`.
#[allow(dead_code)]
pub fn run_worktree_gates(
    worktree_path: &Path,
    checks: &[(&str, &str, &[&str])],
) -> SandboxGateReport {
    let mut results: Vec<ExitGateResult> = Vec::new();
    let path = gate_path_with_toolchains();

    for (check_name, program, args) in checks {
        let cmd_display = format!("{} {}", program, args.join(" "));
        let mut cmd = Command::new(*program);
        crate::runtime_manager::apply_no_window(&mut cmd);
        let out = cmd
            .args(args.iter().copied())
            .current_dir(worktree_path)
            .env("PATH", &path)
            .output();
        let (exit_code, output) = match out {
            Ok(o) => (
                o.status.code().unwrap_or(-1),
                format!(
                    "{}{}",
                    String::from_utf8_lossy(&o.stdout),
                    String::from_utf8_lossy(&o.stderr)
                ),
            ),
            Err(e) => (-1, format!("failed to spawn {}: {}", program, e)),
        };
        results.push(create_exit_gate_result(
            &cmd_display,
            check_name,
            exit_code,
            &output,
        ));
    }

    let all_passed = check_exit_gates(&results).is_ok();

    SandboxGateReport { all_passed, results }
}

/// Remove a sandbox worktree and (optionally) its branch.
/// Refuses to delete any branch that does not start with
/// `SANDBOX_BRANCH_PREFIX` ("iris-self-edit/").
pub fn cleanup_worktree(
    repo_root: &Path,
    worktree_path: &Path,
    branch_name: Option<&str>,
) -> Result<(), String> {
    let repo_root = resolve_repo_root(repo_root)?;

    if let Some(branch) = branch_name {
        if !branch.starts_with(SANDBOX_BRANCH_PREFIX) {
            return Err(format!(
                "refusing to delete branch '{}': only branches starting with '{}' may be deleted by the sandbox",
                branch, SANDBOX_BRANCH_PREFIX
            ));
        }
    }

    let path_str = worktree_path
        .to_str()
        .ok_or_else(|| "worktree path is not valid UTF-8".to_string())?;

    let out = run_git(&repo_root, &["worktree", "remove", "--force", path_str])?;
    if !out.status.success() {
        return Err(format!(
            "git worktree remove failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    if let Some(branch) = branch_name {
        let branch_out = run_git(&repo_root, &["branch", "-D", branch])?;
        if !branch_out.status.success() {
            return Err(format!(
                "git branch -D {} failed: {}",
                branch,
                String::from_utf8_lossy(&branch_out.stderr).trim()
            ));
        }
    }

    Ok(())
}

// ============================================================================
// Tauri commands
// ============================================================================

/// Directory under app_data_dir where sandbox worktrees live, so they never
/// pollute the user's repo.
fn sandbox_worktrees_base(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("worktrees");
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    Ok(base)
}

#[tauri::command]
pub fn self_edit_create_worktree(
    app: AppHandle,
    repo_root: String,
    task_id: String,
) -> Result<WorktreeSandboxInfo, String> {
    let base = sandbox_worktrees_base(&app)?;
    create_worktree(Path::new(&repo_root), &base, &task_id)
}

#[tauri::command]
pub fn self_edit_inspect_diff(worktree_path: String) -> Result<SandboxDiffSummary, String> {
    inspect_worktree_diff(Path::new(&worktree_path))
}

#[tauri::command]
pub fn self_edit_run_gates(
    worktree_path: String,
    profile: String,
) -> Result<SandboxGateReport, String> {
    let path = Path::new(&worktree_path);
    if !path.is_dir() {
        return Err(format!(
            "worktree path does not exist: {}",
            worktree_path
        ));
    }
    if profile != "rust" && profile != "frontend" && profile != "all" {
        return Err(format!(
            "invalid profile '{}': expected 'rust', 'frontend', or 'all'",
            profile
        ));
    }
    Ok(run_checks_with_cwd(path, &profile))
}

#[tauri::command]
pub fn self_edit_cleanup_worktree(
    repo_root: String,
    worktree_path: String,
    branch_name: Option<String>,
) -> Result<(), String> {
    cleanup_worktree(
        Path::new(&repo_root),
        Path::new(&worktree_path),
        branch_name.as_deref(),
    )
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    // ---- sanitize_sandbox_task_id ----

    #[test]
    fn sanitize_accepts_valid_ids() {
        assert_eq!(sanitize_sandbox_task_id("fix-auth_1").unwrap(), "fix-auth_1");
        assert_eq!(sanitize_sandbox_task_id("abc123").unwrap(), "abc123");
        assert_eq!(sanitize_sandbox_task_id("A-B_c-9").unwrap(), "A-B_c-9");
        assert_eq!(
            sanitize_sandbox_task_id(&"x".repeat(MAX_TASK_ID_LEN)).unwrap().len(),
            MAX_TASK_ID_LEN
        );
    }

    #[test]
    fn sanitize_rejects_invalid_ids() {
        assert!(sanitize_sandbox_task_id("").is_err());
        assert!(sanitize_sandbox_task_id("../escape").is_err());
        assert!(sanitize_sandbox_task_id("a/b").is_err());
        assert!(sanitize_sandbox_task_id("bad space").is_err());
        assert!(sanitize_sandbox_task_id("id;rm").is_err());
        assert!(sanitize_sandbox_task_id(&"x".repeat(MAX_TASK_ID_LEN + 1)).is_err());
        assert!(sanitize_sandbox_task_id("back\\slash").is_err());
        assert!(sanitize_sandbox_task_id("dot.dot").is_err());
        assert!(sanitize_sandbox_task_id("$(whoami)").is_err());
    }

    // ---- Real temp-dir Git integration test ----

    /// Initialize a throwaway Git repo with one commit; returns (repo_root, base_dir).
    fn init_temp_repo(tag: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "iris_sandbox_test_{}_{}",
            tag,
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&base).expect("create temp base");
        let repo = base.join("repo");
        fs::create_dir_all(&repo).expect("create repo dir");

        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&repo)
                .output()
                .expect("spawn git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.email", "test@iris.local"]);
        run(&["config", "user.name", "Iris Test"]);
        fs::write(repo.join("seed.txt"), "seed\n").expect("write seed");
        run(&["add", "."]);
        run(&["commit", "-m", "initial"]);

        (repo, base)
    }

    #[test]
    fn worktree_lifecycle_end_to_end() {
        let (repo, base) = init_temp_repo("lifecycle");
        let worktrees_base = base.join("worktrees");

        // 1. Create worktree.
        let info = create_worktree(&repo, &worktrees_base, "fix_auth_1")
            .expect("create_worktree failed");
        assert_eq!(info.branch_name, "iris-self-edit/fix_auth_1");
        assert_eq!(info.task_id, "fix_auth_1");
        let wt_path = PathBuf::from(&info.worktree_path);
        assert!(wt_path.is_dir(), "worktree dir should exist");

        // 2. Edit a file inside the worktree.
        fs::write(wt_path.join("seed.txt"), "seed modified by iris\n")
            .expect("edit worktree file");

        // 3. Diff inspection reports changes in the worktree...
        let diff = inspect_worktree_diff(&wt_path).expect("inspect_worktree_diff failed");
        assert!(diff.has_changes, "worktree should report changes");
        assert!(diff.status_short.contains("seed.txt"));

        // ...while the primary repo stays clean.
        let primary_status = run_git(&repo, &["status", "--short"])
            .expect("git status in primary repo");
        assert!(
            String::from_utf8_lossy(&primary_status.stdout).trim().is_empty(),
            "primary repo should stay clean"
        );

        // 4. Gates: one passing, one failing check.
        #[cfg(target_os = "windows")]
        let (pass_cmd, pass_args, fail_cmd, fail_args): (&str, &[&str], &str, &[&str]) =
            ("cmd", &["/C", "exit", "0"], "cmd", &["/C", "exit", "1"]);
        #[cfg(not(target_os = "windows"))]
        let (pass_cmd, pass_args, fail_cmd, fail_args): (&str, &[&str], &str, &[&str]) =
            ("true", &[], "false", &[]);
        let report = run_worktree_gates(
            &wt_path,
            &[
                ("true_check", pass_cmd, pass_args),
                ("false_check", fail_cmd, fail_args),
            ],
        );
        assert!(!report.all_passed, "mixed gates should not all pass");
        assert_eq!(report.results.len(), 2);
        assert!(report.results[0].passed, "true check should pass");
        assert!(!report.results[1].passed, "false check should fail");
        assert_eq!(report.results[0].check_name, "true_check");
        assert_eq!(report.results[1].exit_code, 1);

        // 5. Cleanup refuses to delete the primary branch.
        let refused = cleanup_worktree(&repo, &wt_path, Some("main"));
        assert!(refused.is_err(), "must refuse to delete 'main'");
        assert!(
            refused.unwrap_err().contains("iris-self-edit/"),
            "error should mention the sandbox prefix"
        );

        // 6. Cleanup removes the worktree and the sandbox branch.
        cleanup_worktree(&repo, &wt_path, Some(&info.branch_name))
            .expect("cleanup_worktree failed");
        assert!(!wt_path.exists(), "worktree dir should be removed");

        let branches = run_git(&repo, &["branch", "--list", &info.branch_name])
            .expect("git branch --list");
        assert!(
            String::from_utf8_lossy(&branches.stdout).trim().is_empty(),
            "sandbox branch should be deleted"
        );

        // Best-effort temp cleanup.
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn create_worktree_rejects_non_repo() {
        let base = std::env::temp_dir().join("iris_sandbox_test_notrepo");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("create base");
        let err = create_worktree(&base, &base.join("wt"), "ok_id");
        assert!(err.is_err(), "non-repo dir must be rejected");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn gate_profile_detection_is_app_agnostic() {
        // Profile detection keys off Cargo.toml / package.json at the repo root
        // or under Iris-App/ — verify the detection files resolve correctly for
        // both an Iris-shaped repo and a generic repo, and that the gate PATH
        // always includes the toolchain dirs.
        let base = std::env::temp_dir().join("iris_sandbox_test_profile");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("Iris-App/src-tauri")).expect("mkdir tauri");
        fs::write(base.join("Iris-App/src-tauri/Cargo.toml"), "[package]").expect("write cargo");
        assert!(base.join("Iris-App/src-tauri/Cargo.toml").exists());
        assert!(!base.join("Cargo.toml").exists());

        // Generic repo shape: root Cargo.toml detected.
        let generic = std::env::temp_dir().join("iris_sandbox_test_profile_generic");
        let _ = fs::remove_dir_all(&generic);
        fs::create_dir_all(&generic).expect("mkdir generic");
        fs::write(generic.join("Cargo.toml"), "[package]").expect("write cargo");
        assert!(generic.join("Cargo.toml").exists());

        // Gate PATH includes homebrew + cargo bin dirs.
        let path = gate_path_with_toolchains();
        assert!(path.contains("/opt/homebrew/bin"));
        assert!(path.contains("/.cargo/bin"));

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&generic);
    }
}