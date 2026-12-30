# Iris Monorepo Agent Rules

## Monolith Protection
- NEVER read `Iris-App/src-tauri/src/commands.rs` (~12.7k lines), `agent_executor.rs` (~7.8k lines), or `Iris-App/src/App.tsx` (~16.7k lines) without explicit bounded `start_line` and `end_line` (<= 150 lines per read).
- Build new capabilities in NEW focused modules (`src-tauri/src/<feature>.rs`, `src/components/<Feature>.tsx`) instead of growing monolith files; keep wiring edits minimal.
- NEVER read, search, or edit `target/`, `node_modules/`, `dist/`, `Builds/`, `*.checkpoint.*`, or `iris_memory/`.

## Shell & Platform Discipline
- Windows PC uses PowerShell 5.1: chain commands with `;`, NEVER `&&` or `&`.
- macOS uses `zsh` and needs `export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"` when invoking `cargo` or `npm`.
- Always pipe verbose build/test logs through bounded tailing when inspecting errors, and NEVER re-run an unchanged failing command without editing a file first.

## Verification & Git Hygiene
- Stage ONLY explicitly modified/created files — never `Iris-App/package-lock.json` or `.DS_Store`.
- Rust gate: `cargo check` and `cargo test` in `Iris-App/src-tauri`.
- Frontend gate: `npm run check` and `node --test tests/frontend.test.mjs` in `Iris-App`.
- Never claim a pass or commit SHA without running the command in the current turn.
