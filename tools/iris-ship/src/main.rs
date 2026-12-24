//! iris-ship — standalone cross-platform CLI for building, installing,
//! rolling back, and releasing the Iris desktop app.
//!
//! Lives outside `Iris-App/src-tauri` on purpose:
//!   * compiles in seconds (zero dependencies),
//!   * can safely stop / replace a *running* Iris app (no self-lock on Windows).

mod ops;
mod release;

use std::process::ExitCode;

const HELP: &str = "\
iris-ship — Iris build / install / rollback / release CLI

USAGE:
    iris-ship <COMMAND> [OPTIONS]

COMMANDS:
    install --local [--wait-for-pid <pid>] [--no-launch] [--skip-gates]
        Build from the current checkout and swap into the installed app.
        Runs safety gates (cargo test, npm run check, frontend tests)
        unless --skip-gates. Waits for <pid> to exit (Windows lock release),
        snapshots the old install for rollback, swaps the bundle, relaunches
        and auto-rolls-back if the new app crashes within 5 seconds.

    install --version <tag_or_sha> [--no-launch]
        Install a specific git tag (v-prefixed, downloaded via `gh release
        download`) or commit SHA (built in a temporary git worktree).
        Results are cached under ~/.iris-ship/cache/<tag_or_sha>/.

    rollback [--no-launch]
        Restore the newest valid snapshot from ~/.iris-ship/rollback/
        (newest 3 are kept) and relaunch.

    release <semver> [--draft | --publish] [--install]
        Verify clean tree + passing gates, sync <semver> across
        package.json / Cargo.toml / tauri.conf.json, tag v<semver> and
        create a GitHub release (draft by default; --publish required for
        public). --install also installs straight from the local build.

OPTIONS:
    --repo <path>   Explicit repo root (default: auto-detected by walking up
                   from the current directory until Iris-App/src-tauri exists)
    -h, --help      Print this help
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        print!("{HELP}");
        return ExitCode::SUCCESS;
    }

    let parsed = match ops::parse_args(&args) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("iris-ship: {e}\n\n{HELP}");
            return ExitCode::FAILURE;
        }
    };

    let result = match parsed.command {
        ops::Sub::Install { .. } => ops::cmd_install(&parsed),
        ops::Sub::Rollback { .. } => ops::cmd_rollback(&parsed),
        ops::Sub::Release { .. } => release::cmd_release(&parsed),
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("iris-ship: error: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn help_text_mentions_every_subcommand() {
        for sub in ["install", "rollback", "release"] {
            assert!(HELP.contains(sub), "HELP missing {sub}");
        }
    }
}
