# Iris Architecture Map (Quick Index)

## Rust Backend (`Iris-App/src-tauri/src/`)
- `main.rs` — module declarations & `tauri::generate_handler![]` registrations
- `commands.rs` — Tauri IPC commands, `submit_turn`, `compile_agent_context`, integrity policy, project/repo store
- `agent_executor.rs` — core tool loop, model budget, observation compaction, vision pre-pass, pause/resume
- `agent_tools.rs` — file tools (`read_file`, `edit_file`, `write_file`, `list_files`, `search_files`, `project_files`), MCP bridge dispatch
- `agent_guards.rs` — 4D stagnation ladder, cycle detection, soft-blocking, loop recovery
- `local_command.rs` — sandboxed shell execution (`run_command`), cwd scoping, output compaction
- `trudge_runner.rs` — tier classification, working ledger, clean-desk shelving, resume packets
- `roles.rs` — built-in & custom stackable roles, prompt composition, `read_only` enforcement
- `irisweb_graph.rs` / `dataweb.rs` — `.irisweb` associative memory graph (facts/decisions/pointers; no raw code chunks)
- `openai_provider.rs` / `ollama_tools.rs` — OpenAI-compatible (Basalt-Ada) & Ollama streaming + tool-call parsers
- `controller_server.rs` — Port 1435 companion/peer HTTP server, PIN pairing, mDNS
- `runtime_manager.rs` / `model_catalog.rs` — hardware detection, Basalt-Ada/Ollama runtime management

## Frontend (`Iris-App/src/`)
- `App.tsx` — main desktop shell, tabs, settings, workspace panels, chat stream handlers
- `App.css` — theme tokens, chat bubbles, modals, popovers, companion panel styles
- `components/CompanionPanel.tsx` — live activity side panel & visual state derivation
- `components/RoleSelectorPopover.tsx` — chat footer stackable role picker
- `components/AutoApprovePopover.tsx` — Autopilot & auto-recover controls
- `tests/frontend.test.mjs` — Node built-in frontend unit & wiring test suite

## Tooling (`tools/iris-ship/`)
- Cross-platform local builder, gate runner, rollback-safe installer (`Iris-Ship-Mac.command`, `Iris-Ship-Windows.bat`)
