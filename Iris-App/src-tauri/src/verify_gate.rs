#![allow(dead_code)]
// Wired into Trudge v2 Reviewer phase in Phase C
//
// Standalone universal verification gate: builds stack-appropriate verify
// commands for a project root, parses their output into a compact report,
// and formats that report for direct feeding into
// `TrudgeOrchestrator::record_review_outcome`.

use serde::{Deserialize, Serialize};
use std::path::Path;

/// One verification command to run for a detected stack.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyCommandSpec {
    pub label: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub stack: String,
}

/// Outcome of running a single verify command, with high-signal errors.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyReport {
    pub passed: bool,
    pub label: String,
    pub exit_code: i32,
    pub summary: String,
    pub key_errors: Vec<String>,
}

/// High-signal error markers worth extracting into `key_errors`.
const ERROR_MARKERS: &[&str] = &[
    "error[",
    "error TS",
    "FAILED",
    "AssertionError",
    "SCRIPT ERROR",
    "Parse Error:",
    "ERROR:",
    "panicked at",
];

/// Fatal markers: even with exit code 0, their presence means the check did
/// not actually pass. Covers Godot runtime script errors and shells that
/// could not find the requested program at all.
const FATAL_MARKERS: &[&str] = &[
    "SCRIPT ERROR",
    "Parse Error:",
    "command not found",
    "not recognized as an internal or external command",
];

/// Default cap on extracted key errors when the caller passes `0`.
const DEFAULT_MAX_ERRORS: usize = 10;

fn root_str(root: &Path) -> String {
    root.to_string_lossy().into_owned()
}

/// Inspect `root` (and `detected_stacks`, falling back to marker files on
/// disk when `detected_stacks` is empty) and build the verification
/// commands for every detected stack. Deduplicates by
/// `(program, args, cwd)`. No hardcoded user-specific OS paths.
pub fn build_verify_commands(root: &Path, detected_stacks: &[String]) -> Vec<VerifyCommandSpec> {
    let root_s = root_str(root);
    let mut specs: Vec<VerifyCommandSpec> = Vec::new();
    let mut seen: Vec<(String, Vec<String>, String)> = Vec::new();

    let mut push = |spec: VerifyCommandSpec, seen: &mut Vec<(String, Vec<String>, String)>| {
        let key = (spec.program.clone(), spec.args.clone(), spec.cwd.clone());
        if !seen.contains(&key) {
            seen.push(key);
            specs.push(spec);
        }
    };

    // Rust: Cargo.toml present.
    if detected_stacks.iter().any(|s| s == "rust") || root.join("Cargo.toml").is_file() {
        push(
            VerifyCommandSpec {
                label: "Rust cargo check".into(),
                program: "cargo".into(),
                args: vec!["check".into()],
                cwd: root_s.clone(),
                stack: "rust".into(),
            },
            &mut seen,
        );
        push(
            VerifyCommandSpec {
                label: "Rust cargo test".into(),
                program: "cargo".into(),
                args: vec!["test".into(), "--no-fail-fast".into()],
                cwd: root_s.clone(),
                stack: "rust".into(),
            },
            &mut seen,
        );
    }

    // Node/TS: package.json present; parse `scripts` safely.
    if detected_stacks.iter().any(|s| s == "node") || root.join("package.json").is_file() {
        let pkg = root.join("package.json");
        let scripts = std::fs::read_to_string(&pkg)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|v| v.get("scripts").cloned())
            .unwrap_or(serde_json::Value::Null);

        let has_script = |name: &str| -> bool {
            scripts
                .get(name)
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
        };

        if has_script("check") {
            push(
                VerifyCommandSpec {
                    label: "npm run check".into(),
                    program: "npm".into(),
                    args: vec!["run".into(), "check".into()],
                    cwd: root_s.clone(),
                    stack: "node".into(),
                },
                &mut seen,
            );
        }
        if has_script("test") {
            // Skip npm's default placeholder test script.
            let is_placeholder = scripts
                .get("test")
                .and_then(|v| v.as_str())
                .map(|s| s.contains("no test specified"))
                .unwrap_or(false);
            if !is_placeholder {
                push(
                    VerifyCommandSpec {
                        label: "npm test".into(),
                        program: "npm".into(),
                        args: vec!["test".into()],
                        cwd: root_s.clone(),
                        stack: "node".into(),
                    },
                    &mut seen,
                );
            }
        }
    }

    // Godot: project.godot present.
    if detected_stacks.iter().any(|s| s == "godot") || root.join("project.godot").is_file() {
        push(
            VerifyCommandSpec {
                label: "Godot headless smoke check".into(),
                program: "godot".into(),
                args: vec![
                    "--headless".into(),
                    "--path".into(),
                    root_s.clone(),
                    "--quit-after".into(),
                    "3".into(),
                ],
                cwd: root_s.clone(),
                stack: "godot".into(),
            },
            &mut seen,
        );
    }

    // Python: pyproject.toml or pytest.ini present.
    if detected_stacks.iter().any(|s| s == "python")
        || root.join("pyproject.toml").is_file()
        || root.join("pytest.ini").is_file()
    {
        push(
            VerifyCommandSpec {
                label: "Python pytest".into(),
                program: "pytest".into(),
                args: vec!["-q".into()],
                cwd: root_s.clone(),
                stack: "python".into(),
            },
            &mut seen,
        );
    }

    specs
}

/// Build a compact `VerifyReport` from a command's exit code and combined
/// output. `passed` requires `exit_code == 0` AND no fatal runtime script
/// error markers (`SCRIPT ERROR`, `Parse Error:`) in the combined output
/// (Godot smoke checks can exit 0 while scripts still failed).
pub fn parse_verify_output(
    label: &str,
    exit_code: i32,
    stdout: &str,
    stderr: &str,
    max_errors: usize,
) -> VerifyReport {
    let cap = if max_errors == 0 {
        DEFAULT_MAX_ERRORS
    } else {
        max_errors
    };
    let combined = format!("{stdout}\n{stderr}");
    let fatal = FATAL_MARKERS.iter().any(|m| combined.contains(m));
    let passed = exit_code == 0 && !fatal;

    // Extract deduplicated, trimmed high-signal error lines, capped.
    let mut key_errors: Vec<String> = Vec::new();
    for line in combined.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if ERROR_MARKERS.iter().any(|m| trimmed.contains(m)) {
            let owned = trimmed.to_string();
            if !key_errors.contains(&owned) {
                key_errors.push(owned);
                if key_errors.len() >= cap {
                    break;
                }
            }
        }
    }

    let summary = if passed {
        format!("{label}: PASS (exit {exit_code})")
    } else if fatal {
        format!(
            "{label}: FAIL (exit {exit_code}, fatal marker in output: {})",
            FATAL_MARKERS
                .iter()
                .filter(|m| combined.contains(**m))
                .map(|m| m.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        )
    } else {
        format!("{label}: FAIL (exit {exit_code})")
    };

    VerifyReport {
        passed,
        label: label.to_string(),
        exit_code,
        summary,
        key_errors,
    }
}

/// Guards against phantom step receipts: a reply that claims
/// `STEP_RECEIPT:` + `STATUS: PASS` without any mutating or verifying tool
/// call cannot be honest. Returns `Some(reason)` when the receipt is
/// suspected phantom, `None` when the reply is clean or backed by evidence.
pub fn validate_step_receipt_evidence(
    reply: &str,
    mutating_or_verify_calls: usize,
) -> Option<String> {
    let upper = reply.to_uppercase();
    let claims_receipt = upper.contains("STEP_RECEIPT:");
    let claims_pass = upper.contains("STATUS: PASS");
    if claims_receipt && claims_pass && mutating_or_verify_calls == 0 {
        return Some(
            "reply claims STEP_RECEIPT STATUS: PASS but made 0 mutating/verify calls".to_string(),
        );
    }
    None
}

/// Format a report as a single review-outcome string suitable for feeding
/// directly into `TrudgeOrchestrator::record_review_outcome`.
pub fn format_verify_report_for_reviewer(report: &VerifyReport) -> String {
    let mut out = report.summary.clone();
    if !report.key_errors.is_empty() {
        out.push('\n');
        for err in &report.key_errors {
            out.push_str("- ");
            out.push_str(err);
            out.push('\n');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn mixed_fixture_builds_expected_commands_without_duplicates() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"name":"demo","scripts":{"check":"tsc --noEmit","test":"vitest run"}}"#,
        )
        .unwrap();
        std::fs::write(root.join("project.godot"), "config/version=4\n").unwrap();

        let cmds = build_verify_commands(root, &[]);
        let keys: Vec<(String, Vec<String>, String)> = cmds
            .iter()
            .map(|c| (c.program.clone(), c.args.clone(), c.cwd.clone()))
            .collect();
        // No duplicates by (program, args, cwd).
        let mut sorted = keys.clone();
        sorted.sort();
        let deduped_len = {
            let mut s = sorted.clone();
            s.dedup();
            s.len()
        };
        assert_eq!(keys.len(), deduped_len, "commands must be deduplicated");

        let labels: Vec<&str> = cmds.iter().map(|c| c.label.as_str()).collect();
        assert!(labels.contains(&"Rust cargo check"));
        assert!(labels.contains(&"Rust cargo test"));
        assert!(labels.contains(&"npm run check"));
        assert!(labels.contains(&"npm test"));
        assert!(labels.contains(&"Godot headless smoke check"));
        assert!(!labels.contains(&"Python pytest"));

        let godot = cmds.iter().find(|c| c.stack == "godot").unwrap();
        assert_eq!(godot.args[1], "--path");
        assert_eq!(godot.args[2], root_str(root));
        assert_eq!(godot.args[3], "--quit-after");
        assert_eq!(godot.args[4], "3");
    }

    #[test]
    fn placeholder_test_script_skips_npm_test() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("package.json"),
            r#"{"name":"demo","scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}"#,
        )
        .unwrap();

        let cmds = build_verify_commands(root, &[]);
        assert!(
            !cmds.iter().any(|c| c.label == "npm test"),
            "npm test must be skipped for the default placeholder script"
        );
        assert!(cmds.is_empty());
    }

    #[test]
    fn godot_script_error_fails_despite_zero_exit_code() {
        let stdout = "SCRIPT ERROR: Invalid call. Nonexistent function 'foo'.\nParse Error: unexpected token\n";
        let report = parse_verify_output("Godot headless smoke check", 0, stdout, "", 10);
        assert!(!report.passed, "fatal script markers must override exit 0");
        assert_eq!(
            report.key_errors,
            vec![
                "SCRIPT ERROR: Invalid call. Nonexistent function 'foo'.".to_string(),
                "Parse Error: unexpected token".to_string()
            ]
        );
        assert!(report.summary.contains("FAIL"));
    }

    #[test]
    fn rust_errors_extracted_and_capped() {
        let mut stdout = String::new();
        for i in 0..15 {
            stdout.push_str(&format!(
                "error[E0308]: mismatched types at line {i}\npanicked at src/lib.rs:{i}\n"
            ));
        }
        let report = parse_verify_output("Rust cargo test", 101, &stdout, "", 0);
        assert!(!report.passed);
        assert_eq!(
            report.key_errors.len(),
            DEFAULT_MAX_ERRORS,
            "max_errors=0 must fall back to the default cap of 10"
        );
        assert!(report.key_errors.iter().all(|e| e.contains("error[E0308]") || e.contains("panicked at")));

        let capped = parse_verify_output("Rust cargo test", 101, &stdout, "", 3);
        assert_eq!(capped.key_errors.len(), 3);
    }

    #[test]
    fn missing_command_fails_despite_any_exit_code() {
        let posix = parse_verify_output(
            "Python pytest",
            0,
            "bash: pytest: command not found\n",
            "",
            10,
        );
        assert!(!posix.passed, "command not found must fail even at exit 0");

        let windows = parse_verify_output(
            "npm test",
            1,
            "",
            "'npm' is not recognized as an internal or external command",
            10,
        );
        assert!(!windows.passed, "cmd.exe missing-program marker must fail");
    }

    #[test]
    fn receipt_guard_flags_phantom_and_allows_evidenced() {
        let phantom = "STEP_RECEIPT: PC-W1C\nSTATUS: PASS\nFILES: a.rs\n";
        let flagged = validate_step_receipt_evidence(phantom, 0);
        assert!(flagged.is_some(), "receipt with 0 tool calls must be flagged");

        assert!(validate_step_receipt_evidence(phantom, 1).is_none());
        assert!(validate_step_receipt_evidence(phantom, 3).is_none());
        // No receipt claimed: nothing to guard.
        assert!(validate_step_receipt_evidence("just a normal reply", 0).is_none());
    }
}