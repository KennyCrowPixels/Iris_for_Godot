//! Step 1.3: Scoped local terminal tool (`run_command`).
//!
//! Gives Iris a safe, cross-platform shell runner that can only execute inside the
//! active project's `manipulation_root_path`, a linked enabled repository root, or an
//! active `git_worktree_sandbox` worktree path. Hard destructive commands are always
//! rejected (even under Autopilot); safe read/verify prefixes can auto-approve.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Default child-process timeout.
pub const DEFAULT_TIMEOUT_SECS: u64 = 60;
/// Maximum configurable timeout.
pub const MAX_TIMEOUT_SECS: u64 = 300;
/// Hard cap on combined stdout/stderr characters returned to the model.
pub const MAX_OUTPUT_CHARS: usize = 6_000;
/// Lines kept from the head of oversized output.
const HEAD_LINES: usize = 25;
/// Lines kept from the tail of oversized output.
const TAIL_LINES: usize = 45;

/// Default safe read/verify prefixes that may run without an interactive prompt.
/// User-editable via `SetupFlags.terminal_auto_approve_prefixes`.
pub fn default_auto_approve_prefixes() -> Vec<String> {
    [
        "cargo check",
        "cargo test",
        "npm run check",
        "node --test",
        "git status",
        "git diff",
        "git log",
        "ls",
        "pwd",
        "which",
    ]
    .iter()
    .map(|prefix| prefix.to_string())
    .collect()
}

/// Result of one scoped command run, serialized back to the model.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub cwd: String,
    pub timed_out: bool,
    pub truncated: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Why a command was rejected before execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rejection {
    /// Matches the hard destructive blocklist (never runnable, even in Autopilot).
    Blocked(String),
}

/// Hard destructive blocklist patterns (lowercased substring match). Always rejected.
fn blocked_patterns() -> Vec<&'static str> {
    vec![
        "rm -rf /",
        "rm -rf ~",
        "sudo ",
        "mkfs",
        "dd if=",
        "shutdown",
        "reboot",
        "format ",
        "git push --force",
        "git push -f",
    ]
}

/// Normalize a command for safety inspection: collapse whitespace runs to single
/// spaces and lowercase, so `rm  -rf  /` still matches the blocklist.
fn normalize(command: &str) -> String {
    command.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// True when the command matches a hard destructive blocklist pattern.
pub fn is_blocked(command: &str) -> bool {
    let normalized = normalize(command);
    blocked_patterns().iter().any(|pattern| normalized.contains(pattern))
}

/// True when the command chains into another command (`;`, `&&`, `|`, backtick, `$(`).
/// Chaining is allowed only when EVERY chained segment starts with an allowlisted prefix.
fn has_chaining(command: &str) -> bool {
    command.contains(';')
        || command.contains("&&")
        || command.contains('|')
        || command.contains('`')
        || command.contains("$(")
}

/// Split a command into chained segments on `;`, `&&`, `|`.
fn split_segments(command: &str) -> Vec<String> {
    command
        .split([';', '\n'])
        .flat_map(|part| part.split("&&"))
        .flat_map(|part| part.split('|'))
        .map(|segment| segment.trim().to_string())
        .filter(|segment| !segment.is_empty())
        .collect()
}

/// True when a single (un-chained) command starts with one of the allowlisted prefixes.
fn matches_allowlist(command: &str, prefixes: &[String]) -> bool {
    let normalized = normalize(command);
    prefixes.iter().any(|prefix| {
        let prefix = normalize(prefix);
        if prefix.is_empty() { return false; }
        normalized == prefix || normalized.strip_prefix(&prefix).is_some_and(|rest| rest.starts_with(' '))
    })
}

/// Classify a command for the permission flow.
///
/// - `Err(Rejection::Blocked(_))` for hard destructive patterns.
/// - `Ok(true)` when the command (and every chained segment) is allowlisted and can
///   run without a prompt.
/// - `Ok(false)` when the command is safe but needs interactive approval.
pub fn classify_command(command: &str, prefixes: &[String]) -> Result<bool, Rejection> {
    let trimmed = command.trim();
    if trimmed.is_empty() { return Err(Rejection::Blocked("empty command".into())); }
    if is_blocked(trimmed) {
        return Err(Rejection::Blocked(format!("'{trimmed}' matches a destructive command blocklist and can never run")));
    }
    if has_chaining(trimmed) {
        // Chained commands auto-approve only when every segment is allowlisted.
        let segments = split_segments(trimmed);
        if !segments.is_empty() && segments.iter().all(|segment| matches_allowlist(segment, prefixes)) {
            return Ok(true);
        }
        return Ok(false);
    }
    Ok(matches_allowlist(trimmed, prefixes))
}

/// Resolve the scoped working directory for a run.
///
/// `requested` (optional) must be an existing directory inside one of the allowed
/// roots; otherwise the first allowed root is used. Path traversal outside every
/// allowed root is rejected.
pub fn resolve_cwd(requested: Option<&str>, allowed_roots: &[PathBuf]) -> Result<PathBuf, String> {
    if allowed_roots.is_empty() {
        return Err("No scoped project root is available; attach a project folder or linked repository first.".into());
    }
    let canonical_root = |path: &PathBuf| -> Option<PathBuf> {
        std::fs::canonicalize(path).ok()
    };
    match requested.map(str::trim).filter(|value| !value.is_empty()) {
        None => allowed_roots.iter().find_map(canonical_root)
            .ok_or_else(|| "The scoped project root does not exist on disk.".to_string()),
        Some(requested) => {
            let candidate = Path::new(requested);
            let candidate_canonical = std::fs::canonicalize(candidate)
                .map_err(|_| format!("cwd '{requested}' does not exist or cannot be resolved"))?;
            if !candidate_canonical.is_dir() {
                return Err(format!("cwd '{requested}' is not a directory"));
            }
            let inside = allowed_roots.iter().filter_map(canonical_root).any(|root| candidate_canonical.starts_with(&root));
            if !inside {
                return Err(format!("cwd '{requested}' is outside the active project, linked repository, or worktree sandbox root"));
            }
            Ok(candidate_canonical)
        }
    }
}

/// Cap combined output cleanly: head 25 lines + tail 45 lines, and at most
/// MAX_OUTPUT_CHARS characters total. Returns (capped_text, truncated).
///
/// Truncation triggers when the text exceeds MAX_OUTPUT_CHARS **or** has more
/// lines than the head+tail window keeps.
pub fn cap_output(text: &str) -> (String, bool) {
    let total_chars = text.chars().count();
    let lines: Vec<&str> = text.lines().collect();
    let too_many_lines = lines.len() > HEAD_LINES + TAIL_LINES;
    if total_chars <= MAX_OUTPUT_CHARS && !too_many_lines { return (text.to_string(), false); }
    let mut capped = String::new();
    if too_many_lines {
        let head: Vec<&str> = lines.iter().take(HEAD_LINES).copied().collect();
        let tail: Vec<&str> = lines[lines.len() - TAIL_LINES..].iter().copied().collect();
        let omitted = lines.len() - HEAD_LINES - TAIL_LINES;
        capped.push_str(&head.join("\n"));
        capped.push_str(&format!("\n[... {omitted} lines truncated ...]\n"));
        capped.push_str(&tail.join("\n"));
    } else {
        capped = text.to_string();
    }
    if capped.chars().count() > MAX_OUTPUT_CHARS {
        capped = capped.chars().take(MAX_OUTPUT_CHARS).collect();
    }
    (capped, true)
}

/// Wave1-pc Part A: bound a single command output stream to a head + tail window.
///
/// Returns `(text, truncated)`. Text that already fits inside the window plus a 120-char
/// slack (enough for the marker line itself) is passed through untouched, so short
/// `cargo check` output is never decorated with a truncation banner.
pub fn compact_command_output(text: &str, head_chars: usize, tail_chars: usize) -> (String, bool) {
    let total = text.chars().count();
    if total <= head_chars + tail_chars + 120 { return (text.to_string(), false); }
    let omitted = total.saturating_sub(head_chars + tail_chars);
    let head: String = text.chars().take(head_chars).collect();
    let tail: String = text.chars().skip(total.saturating_sub(tail_chars)).collect();
    (format!("{head}\n... [truncated {omitted} chars] ...\n{tail}"), true)
}

/// Build an augmented PATH by prepending extra directories that aren't already present.
/// Uses platform-native path separators (`;` on Windows, `:` on Unix).
pub fn build_augmented_path(existing_path: &str, extra_dirs: &[PathBuf]) -> String {
    let mut seen: std::collections::HashSet<PathBuf> = std::env::split_paths(existing_path)
        .map(|p| p.to_path_buf())
        .collect();

    let mut new_entries: Vec<PathBuf> = Vec::new();
    for dir in extra_dirs {
        if !seen.contains(dir.as_path()) && dir.exists() {
            seen.insert(dir.clone());
            new_entries.push(dir.clone());
        }
    }

    // Prepend new entries before existing ones.
    let mut all: Vec<PathBuf> = new_entries;
    all.extend(std::env::split_paths(existing_path));

    let joined = std::env::join_paths(all.clone())
        .map(|os| os.to_string_lossy().to_string());

    joined.unwrap_or_else(|_| {
        // Fallback if join_paths fails (shouldn't happen with valid paths).
        let sep = if cfg!(target_os = "windows") { ";" } else { ":" };
        all.iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join(sep)
    })
}

/// PC-6: Resolve the user's login-shell PATH once and cache the result.
///
/// GUI-launched apps on macOS/Linux often inherit a minimal PATH that lacks the
/// tools the user actually installed (cargo, node, homebrew, etc.). Running the
/// user's `$SHELL` as a login shell once and caching its PATH lets scoped
/// commands find those tools without hardcoding app-specific directories.
#[cfg(not(target_os = "windows"))]
fn resolve_login_shell_path() -> Option<String> {
    static CACHE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| {
        let shell = std::env::var("SHELL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") { "/bin/zsh".to_string() } else { "/bin/sh".to_string() }
            });
        let output = Command::new(&shell)
            .args(["-l", "-c", "printf %s \"$PATH\""])
            .stdin(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if path.is_empty() { None } else { Some(path) }
    })
    .clone()
}

/// Windows GUI apps already inherit the full user + system PATH, so no
/// login-shell discovery is needed; keep the inherited process PATH unchanged.
#[cfg(target_os = "windows")]
fn resolve_login_shell_path() -> Option<String> {
    None
}

/// PC-W1D: OS-appropriate shell syntax hint for prompting the model.
/// Windows hosts run PowerShell 5.1 (chain with `;`, use `Select-String`);
/// macOS/Linux hosts run POSIX `sh`/`zsh` (chain with `&&`, use `grep`).
/// Returns syntax guidance only — never user-specific tool paths.
#[allow(dead_code)]
pub fn active_shell_hint() -> &'static str {
    if cfg!(target_os = "windows") {
        "Shell: PowerShell 5.1 — chain commands with ';' (never '&&'); use Select-String instead of grep."
    } else {
        "Shell: POSIX sh/zsh — chain commands with '&&'; use grep for text search."
    }
}

/// Merge a login-shell PATH string into the current process PATH without
/// duplicates, via [`build_augmented_path`].
fn merge_path_strings(existing_path: &str, extra_path: &str) -> String {
    let extra_dirs: Vec<PathBuf> = std::env::split_paths(extra_path).collect();
    build_augmented_path(existing_path, &extra_dirs)
}

/// Build the environment for the child process.
/// Step 4.2b: Windows-aware — uses USERPROFILE/HOMEPATH and semicolon PATH separator.
/// PC-6: Unix merges the user's login-shell PATH (cached once) with the process
/// PATH so non-interactive shells find `cargo`, `node`, etc. Windows keeps the
/// inherited PATH as-is.
fn build_env() -> std::collections::HashMap<String, String> {
    let mut env = std::collections::HashMap::new();
    if cfg!(target_os = "windows") {
        // Step 4.2b: Windows uses semicolon-separated PATH and USERPROFILE.
        if let Ok(path) = std::env::var("PATH") {
            env.insert("PATH".to_string(), path);
        }
        // Preserve Windows console code page for UTF-8 output.
        env.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());
        if let Ok(profile) = std::env::var("USERPROFILE") { env.insert("USERPROFILE".to_string(), profile); }
    } else {
        // Unix: merge login-shell PATH entries into the process PATH.
        if let Ok(path) = std::env::var("PATH") {
            let merged = match resolve_login_shell_path() {
                Some(login_path) => merge_path_strings(&path, &login_path),
                None => path,
            };
            env.insert("PATH".to_string(), merged);
        }
        if let Ok(home) = std::env::var("HOME") { env.insert("HOME".to_string(), home); }
        if let Ok(lang) = std::env::var("LANG") { env.insert("LANG".to_string(), lang); }
    }
    env
}

/// Run a scoped command synchronously (call from a blocking task).
///
/// The caller must have already classified the command (blocked/allowlisted) and
/// resolved+validated the cwd. macOS/Linux run via a login shell; Windows via
/// PowerShell with no profile.
pub fn run_command(command: &str, cwd: &Path, timeout_secs: u64) -> CommandResult {
    let timeout = Duration::from_secs(timeout_secs.clamp(1, MAX_TIMEOUT_SECS));
    let env = build_env();
    // Step 4.2b: Windows hygiene — use -NoProfile -NonInteractive -ExecutionPolicy Bypass
    // with UTF-8 output encoding, and set [Console]::OutputEncoding for cargo/git.
    let mut process = if cfg!(target_os = "windows") {
        let mut child = Command::new("powershell.exe");
        // Step 4.2c-7: never flash a console window for the scoped shell.
        crate::runtime_manager::apply_no_window(&mut child);
        // Step 4.2b: Wrap command to ensure UTF-8 output and accurate exit codes.
        let wrapped = format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; {} ; exit $LASTEXITCODE",
            command
        );
        child.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &wrapped]);
        child
    } else {
        let shell = if Path::new("/bin/zsh").exists() { "/bin/zsh" } else { "/bin/sh" };
        let mut child = Command::new(shell);
        crate::runtime_manager::apply_no_window(&mut child);
        child.args(["-lc", command]);
        child
    };
    // Step 4.2c-7: Windows canonicalize() yields verbatim `\\?\D:\...` paths that
    // confuse PowerShell 5.1 and look ugly in the reported cwd; strip the prefix.
    let run_dir = strip_windows_verbatim_prefix(cwd);
    process.current_dir(&run_dir);
    process.envs(&env);
    process.stdout(Stdio::piped());
    process.stderr(Stdio::piped());
    process.stdin(Stdio::null());

    let started = Instant::now();
    let child = match process.spawn() {
        Ok(child) => child,
        Err(err) => {
            return CommandResult {
                ok: false,
                exit_code: None,
                cwd: run_dir.to_string_lossy().to_string(),
                timed_out: false,
                truncated: false,
                stdout: String::new(),
                stderr: format!("Failed to spawn shell: {err}"),
            };
        }
    };
    // Enforce the timeout by polling until exit or deadline, then killing cleanly.
    let mut child = child;
    let mut timed_out = false;
    let output = loop {
        match child.try_wait() {
            Ok(Some(_status)) => break child.wait_with_output(),
            Ok(None) if started.elapsed() >= timeout => {
                let _ = child.kill();
                timed_out = true;
                break child.wait_with_output();
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(err) => break Err(err),
        }
    };
    let (stdout_raw, stderr_raw, exit_code) = match output {
        Ok(output) => (
            String::from_utf8_lossy(&output.stdout).to_string(),
            String::from_utf8_lossy(&output.stderr).to_string(),
            output.status.code(),
        ),
        // wait_with_output only errors on IO failure.
        Err(err) => (String::new(), format!("Command execution failed: {err}"), None),
    };
    let (stdout, head_trunc) = cap_output(&stdout_raw);
    let (mut stderr, tail_trunc) = cap_output(&stderr_raw);
    // Step 4.2c-7: PowerShell 5.1 rejects `&&` / bare `&` chaining with opaque
    // parser errors; append a one-line hint so the model self-corrects on retry.
    if cfg!(target_os = "windows") && (stderr.contains("'&&' is not a valid statement separator")
        || (stderr.contains("InvalidEndOfLine") && stderr.contains("&&"))
        || stderr.contains("AmpersandNotAllowed"))
    {
        stderr.push_str("\nHINT: Windows PowerShell 5.1 does not support '&&' or bare '&'. Chain commands with ';' (or 'if ($?) { ... }'), and use PowerShell cmdlets (Select-String, Get-Content) instead of grep/sed.");
    }
    CommandResult {
        ok: exit_code == Some(0) && !timed_out,
        exit_code,
        cwd: run_dir.to_string_lossy().to_string(),
        timed_out,
        truncated: head_trunc || tail_trunc,
        stdout,
        stderr,
    }
}

/// Step 4.2c-7: Convert Windows verbatim `\\?\D:\...` paths (produced by
/// `fs::canonicalize`) back to plain `D:\...` so PowerShell and the reported cwd
/// stay clean. `\\?\UNC\server\share` is preserved as-is, and non-Windows or
/// non-verbatim paths are returned unchanged.
pub fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let text = path.to_string_lossy();
        if text.starts_with(r"\\?\UNC\") {
            // UNC verbatim paths are already valid; keep them untouched.
            return path.to_path_buf();
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            // Drive-verbatim `\\?\D:\...` -> plain `D:\...`.
            let mut chars = rest.chars();
            let first = chars.next().unwrap_or('\\');
            let second = chars.next().unwrap_or('\\');
            if second == ':' {
                let drive = format!("{first}:\\");
                let tail: String = chars.collect();
                return PathBuf::from(format!("{drive}{tail}"));
            }
        }
        path.to_path_buf()
    }
    #[cfg(not(target_os = "windows"))]
    {
        path.to_path_buf()
    }
}

/// True when the command is safe to auto-approve (allowlisted, not blocked, no
/// unsafe chaining into non-allowlisted commands).
pub fn is_auto_approvable(command: &str, prefixes: &[String]) -> bool {
    classify_command(command, prefixes).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn destructive_blocklist_rejects_hard_dangerous_commands() {
        assert!(is_blocked("rm -rf /"));
        assert!(is_blocked("sudo rm -rf foo"));
        assert!(is_blocked("git push --force origin main"));
        assert!(is_blocked("git push -f origin master"));
        assert!(is_blocked("mkfs.ext4 /dev/disk2"));
        assert!(is_blocked("dd if=/dev/zero of=/dev/disk2"));
        assert!(is_blocked("shutdown -h now"));
        assert!(is_blocked("reboot"));
        assert!(is_blocked("format D:"));
        assert!(is_blocked("rm  -rf  ~")); // whitespace-normalized match
        // Safe commands are not blocked.
        assert!(!is_blocked("cargo test"));
        assert!(!is_blocked("git status"));
        assert!(!is_blocked("rm -rf build")); // scoped rm is not on the hard blocklist
    }

    #[test]
    fn safe_prefix_allowlist_approves_and_rejects_chained_escape() {
        let prefixes = default_auto_approve_prefixes();
        assert!(is_auto_approvable("cargo test", &prefixes));
        assert!(is_auto_approvable("cargo test --release", &prefixes));
        assert!(is_auto_approvable("git status", &prefixes));
        // Chained into a non-allowlisted command: NOT auto-approvable.
        assert!(!is_auto_approvable("cargo test && rm -rf build", &prefixes));
        // Chained entirely of allowlisted segments: auto-approvable.
        assert!(is_auto_approvable("git status && git diff", &prefixes));
        // Un-allowlisted but safe command: needs approval, not blocked.
        assert_eq!(classify_command("npm run build", &prefixes), Ok(false));
        // Blocked command is rejected even if it starts with an allowlisted prefix.
        assert!(matches!(classify_command("cargo test && sudo rm -rf /", &prefixes), Err(Rejection::Blocked(_))));
    }

    #[test]
    fn cwd_scoping_rejects_paths_outside_project_root() {
        let root = std::env::temp_dir().join(format!("iris_local_cmd_root_{}", std::process::id()));
        let inside = root.join("sub");
        std::fs::create_dir_all(&inside).unwrap();
        let outside = std::env::temp_dir().join(format!("iris_local_cmd_outside_{}", std::process::id()));
        std::fs::create_dir_all(&outside).unwrap();

        // None -> first allowed root.
        let resolved = resolve_cwd(None, &[root.clone()]).unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&root).unwrap());
        // Explicit inside path resolves.
        let resolved = resolve_cwd(Some(inside.to_str().unwrap()), &[root.clone()]).unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&inside).unwrap());
        // Traversal outside the root is rejected.
        let traversal = root.join("..").join("etc");
        assert!(resolve_cwd(Some(traversal.to_str().unwrap()), &[root.clone()]).is_err());
        // A completely outside directory is rejected.
        assert!(resolve_cwd(Some(outside.to_str().unwrap()), &[root.clone()]).is_err());
        // No allowed roots at all is rejected.
        assert!(resolve_cwd(None, &[]).is_err());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn strip_windows_verbatim_prefix_strips_drive_paths_and_leaves_regular_paths() {
        // Step 4.2c-7: `\\?\D:\Iris_for_Godot` -> `D:\Iris_for_Godot` on Windows;
        // regular paths and UNC verbatim paths are left intact everywhere.
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                strip_windows_verbatim_prefix(Path::new(r"\\?\D:\Iris_for_Godot")),
                PathBuf::from(r"D:\Iris_for_Godot")
            );
            assert_eq!(
                strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\proj")),
                PathBuf::from(r"\\?\UNC\server\share\proj")
            );
        }
        // Regular paths are never modified on any platform.
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new("/Users/dev/Iris_for_Godot")),
            PathBuf::from("/Users/dev/Iris_for_Godot")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new("D:\\Iris_for_Godot")),
            PathBuf::from("D:\\Iris_for_Godot")
        );
    }

    #[test]
    fn output_truncation_caps_oversized_output_cleanly() {
        let small = "line one\nline two\n";
        let (capped, truncated) = cap_output(small);
        assert_eq!(capped, small);
        assert!(!truncated);

        // 200 short lines: head 25 + tail 45 kept, middle omitted, flagged truncated.
        let big_text: Vec<String> = (0..200).map(|i| format!("line {i:03}")).collect();
        let big_joined = big_text.join("\n");
        let (capped, truncated) = cap_output(&big_joined);
        assert!(truncated);
        assert!(capped.chars().count() <= MAX_OUTPUT_CHARS);
        assert!(capped.contains("lines truncated"));
        // Head and tail lines are preserved.
        assert!(capped.starts_with("line 000"));
        assert!(capped.ends_with("line 199"));
        // The omitted middle is gone.
        assert!(!capped.contains("line 100\n"));

        // Oversized single-line output: hard char cap still applies.
        let huge = "y".repeat(MAX_OUTPUT_CHARS + 500);
        let (capped, truncated) = cap_output(&huge);
        assert!(truncated);
        assert_eq!(capped.chars().count(), MAX_OUTPUT_CHARS);
    }

    #[test]
    fn compact_command_output_passes_short_text_through_untouched() {
        let short = "cargo : Checking iris-app\nfinished in 0.4s\n";
        let (out, truncated) = compact_command_output(short, 2500, 2500);
        assert_eq!(out, short, "short output must not be decorated");
        assert!(!truncated);
        // Boundary: exactly head + tail + 120 slack still passes through.
        let exact = "a".repeat(2500 + 2500 + 120);
        let (out, truncated) = compact_command_output(&exact, 2500, 2500);
        assert!(!truncated);
        assert_eq!(out.chars().count(), exact.chars().count());
    }

    #[test]
    fn compact_command_output_keeps_head_and_tail_and_reports_omitted_count() {
        // 20,000 chars: head 2500 + tail 2500 kept, 15,000 omitted.
        let long: String = (0..20_000).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
        let (out, truncated) = compact_command_output(&long, 2500, 2500);
        assert!(truncated);
        assert!(out.starts_with(&long[..2500]), "head must be preserved verbatim");
        assert!(out.ends_with(&long[long.chars().count() - 2500..]), "tail must be preserved verbatim");
        assert!(out.contains("... [truncated 15000 chars] ..."), "marker must report the omitted count: {out}");
        // Empty text never truncates.
        let (out, truncated) = compact_command_output("", 2500, 2500);
        assert_eq!(out, "");
        assert!(!truncated);
    }

    #[test]
    fn run_command_executes_and_reports_exit_code() {
        let root = std::env::temp_dir().join(format!("iris_local_cmd_run_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        #[cfg(target_os = "windows")]
        let result = run_command("Write-Output 'hello'", &root, 30);
        #[cfg(not(target_os = "windows"))]
        let result = run_command("echo hello", &root, 30);
        assert!(result.ok, "stderr: {}", result.stderr);
        assert_eq!(result.exit_code, Some(0));
        assert!(result.stdout.contains("hello"));
        assert!(!result.timed_out);
        assert!(!result.truncated);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn build_augmented_path_prepends_missing_dirs() {
        // Create a temp dir to test with.
        let tmp = std::env::temp_dir().join(format!("iris_test_augment_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);

        let existing = "/usr/bin:/bin";
        let extra = vec![tmp.clone()];
        let result = build_augmented_path(existing, &extra);

        // The temp dir should be prepended.
        assert!(result.starts_with(&tmp.to_string_lossy().to_string()));
        assert!(result.contains("/usr/bin"));
        assert!(result.contains("/bin"));

        // Running it again with the same extra dirs should not duplicate them.
        let result2 = build_augmented_path(existing, &extra);
        assert_eq!(result, result2);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn merge_path_strings_deduplicates_entries() {
        // PC-6: merging a login-shell PATH string with a minimal system PATH
        // must produce deduplicated entries, with new dirs prepended.
        let tmp = std::env::temp_dir().join(format!("iris_test_merge_path_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let tmp_str = tmp.to_string_lossy().to_string();
        let sep = if cfg!(target_os = "windows") { ";" } else { ":" };

        // The login-shell PATH contains the temp dir plus an entry already in
        // the system PATH; the temp dir itself appears twice (dedup check).
        let system_path = format!("/usr/bin{sep}/bin");
        let login_shell_path = format!("{tmp_str}{sep}{tmp_str}{sep}/usr/bin");

        let merged = merge_path_strings(&system_path, &login_shell_path);
        let entries: Vec<PathBuf> = std::env::split_paths(&merged).collect();

        // The temp dir is prepended exactly once.
        let tmp_count = entries.iter().filter(|p| *p == Path::new(&tmp)).count();
        assert_eq!(tmp_count, 1, "temp dir must appear exactly once in: {merged}");
        assert_eq!(entries.first(), Some(&tmp));
        // No duplicate /usr/bin entries.
        let usr_bin_count = entries.iter().filter(|p| p.to_string_lossy() == "/usr/bin").count();
        assert_eq!(usr_bin_count, 1, "/usr/bin must appear exactly once in: {merged}");
        // Original system entries are preserved.
        assert!(entries.iter().any(|p| p.to_string_lossy() == "/bin"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn active_shell_hint_matches_target_os() {
        // PC-W1D: the hint must reflect the OS it runs on and never embed
        // user-specific tool paths.
        let hint = active_shell_hint();
        assert!(!hint.is_empty());
        if cfg!(target_os = "windows") {
            assert!(hint.contains("PowerShell 5.1"));
            assert!(hint.contains("';'"));
            assert!(hint.contains("Select-String"));
        } else {
            assert!(hint.contains("sh/zsh"));
            assert!(hint.contains("&&"));
            assert!(hint.contains("grep"));
        }
    }
}