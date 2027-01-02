// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;
use crate::commands::ensure_model;
mod agent_runtime;
mod agent_guards;
mod model_catalog;
mod ollama_tools;
mod openai_provider;
mod dataweb;
mod platform_macos;
mod commands;
mod ollama_discovery;
mod sidecars;
mod qdrant_memory;
mod qdrant_codebase;
mod trudge_runner;
mod irisweb_graph;
mod self_edit_sandbox;
mod local_command;
mod roles;
mod runtime_manager;
// Wired into Companion macro tab in Phase C
mod companion_store;
mod project_map;
// Wired into agent_executor.rs in Phase C
mod vision_critique;
// Wired into commands.rs in Phase C
mod prompt_suggestions;
// Wired into agent_executor.rs in Phase C
mod trudge_orchestrator;
// Wired into Trudge v2 Reviewer phase in Phase C
mod verify_gate;
// Wired into agent_executor.rs in Phase C/E
mod mcp_tool_selector;
// Wired into controller_server.rs in Phase E
mod peer_snapshot_builder;
mod peer_mesh_registry;
// Wired into controller_server.rs in Phase E
mod peer_mesh_snapshot_merge;
// Wired into controller_server.rs in Phase E
mod peer_mesh_wire;
// Standalone bridge diagnostics (PC-18)
mod bridge_diagnostics;
// Standalone peer-mesh backoff policy (PC-19)
mod peer_mesh_backoff;
// Standalone companion chime policy (PC-20)
mod companion_chime_policy;
// Standalone peer-mesh dispatch & role-handoff policy (PC-21)
mod peer_mesh_routing;
// Standalone peer-mesh Phase C/E capability compatibility helpers (PC-22)
mod peer_mesh_capabilities;
// Standalone peer-mesh health rollup summary helper (PC-23)
mod peer_mesh_health_rollup;
// Standalone peer-mesh HTTP client & baton fencing (PC-W2A)
mod peer_mesh_client;
// Standalone dynamic peer work queue (PC-W2C-1)
mod peer_work_queue;
// Standalone LAN mDNS auto-discovery (PC-W3A)
mod peer_discovery;
mod peer_agent_tools;
use commands::ensure_coder_lite_model;
use crate::commands::ensure_ollama_running_once;

/// Step 4.0b: `--headless` boot mode. When present, Iris starts on an unattended or
/// locked machine with the GUI window hidden, auto-starts the controller server on
/// port 1435 using the saved config (or defaults), and appends status lines to
/// `<app_data>/iris-headless.log`. Pure parsing so it is unit-testable.
pub fn parse_headless_flag(args: &[String]) -> bool {
    args.iter().skip(1).any(|arg| arg == "--headless")
}

/// Step 4.0b: append one timestamped line to `<app_data>/iris-headless.log`.
/// Best-effort: any I/O error is swallowed so headless boot never fails on logging.
fn append_headless_log(app_data: &std::path::Path, message: &str) {
    use std::io::Write;
    let path = app_data.join("iris-headless.log");
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{}] {message}", epoch_now());
    }
}

/// Minimal UTC timestamp without pulling in a full datetime crate.
fn epoch_now() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| format!("{}s-epoch", d.as_secs()))
        .unwrap_or_else(|_| "unknown".into())
}

#[cfg(test)]
mod headless_tests {
    use super::parse_headless_flag;

    #[test]
    fn headless_flag_detected_when_present() {
        let args = vec!["iris-app".to_string(), "--headless".to_string()];
        assert!(parse_headless_flag(&args));
    }

    #[test]
    fn headless_flag_absent_by_default() {
        let args = vec!["iris-app".to_string()];
        assert!(!parse_headless_flag(&args));
        let with_other = vec!["iris-app".to_string(), "--verbose".to_string()];
        assert!(!parse_headless_flag(&with_other));
    }

    #[test]
    fn headless_flag_not_matched_as_substring() {
        let args = vec!["iris-app".to_string(), "--headless-mode".to_string()];
        assert!(!parse_headless_flag(&args));
    }
}

/// Set the macOS Dock icon at runtime so `tauri dev` (bare binary, no .app bundle)
/// shows the Iris flame icon instead of the generic placeholder. Fail-soft: any
/// error is swallowed so the app always launches. Only compiled on macOS.
#[cfg(target_os = "macos")]
fn set_dock_icon() {
    // Padded, Apple-style squircle flame icon (transparent 1024x1024 canvas).
    static DOCK_ICON_PNG: &[u8] = include_bytes!("../icons/icon.png");
    let result = (|| -> Result<(), String> {
        // SAFETY: AppKit calls on the main thread during setup; NSApplication
        // and NSImage are process-wide singletons here.
        unsafe {
            let mtm = objc2::MainThreadMarker::new().ok_or("not on main thread")?;
            let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
            let data = objc2_foundation::NSData::dataWithBytes_length(
                DOCK_ICON_PNG.as_ptr().cast(),
                DOCK_ICON_PNG.len(),
            );
            let image = objc2_app_kit::NSImage::initWithData(
                objc2::AnyThread::alloc(),
                &data,
            )
            .ok_or_else(|| "NSImage init failed".to_string())?;
            app.setApplicationIconImage(Some(&image));
        }
        Ok(())
    })();
    if let Err(err) = result {
        eprintln!("[iris] dock icon not set: {err}");
    }
}

#[cfg(not(target_os = "macos"))]
fn set_dock_icon() {}

fn main() {
    let headless = parse_headless_flag(&std::env::args().collect::<Vec<_>>());
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(move |app| {
            ensure_ollama_running_once();
            set_dock_icon();
            if headless {
                // Step 4.0b: keep the GUI window hidden on unattended/locked machines.
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
                // Auto-start the controller server from saved config (or defaults).
                let config = commands::controller_server::read_controller_config(app.handle().clone())
                    .unwrap_or_else(|_| commands::controller_server::ControllerConfig {
                        port: 1435,
                        allow_read: true,
                        allow_control: false,
                        bind_lan: false,
                        discoverable: false,
                        device_name: None,
                    });
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    match commands::controller_server::start_controller_server(app_handle.clone(), config).await {
                        Ok(status) => {
                            if let Ok(dir) = app_handle.path().app_data_dir() {
                                append_headless_log(&dir, &format!("controller started: {}", status));
                            }
                        }
                        Err(err) => {
                            if let Ok(dir) = app_handle.path().app_data_dir() {
                                append_headless_log(&dir, &format!("controller start failed: {err}"));
                            }
                        }
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::restore_full_tab_memory,
            commands::update_tab_memory,
            commands::get_compiled_context,
            commands::interpret_turn_v2,
            commands::close_tab_and_snapshot,
            commands::restore_last_closed_tab,
            commands::clear_last_closed_tab,
            commands::read_tab_snapshot,
            commands::test_model,
            commands::create_tab_memory,
            ensure_coder_lite_model,
            commands::get_universal_prompts,
            commands::get_tab_context,
            commands::close_window,
            commands::list_open_tabs,
            ensure_model,
            commands::update_snapshot_memory,
            commands::debug_memory_dir,
            commands::debug_list_open_tab_files,
            commands::seed_open_tabs_from_dev_dir,
            commands::show_devtools,
            commands::sanitize_tab_titles,
            commands::check_ollama_installed,
            commands::get_setup_flags,
            commands::resolve_github_release_asset,
            commands::set_setup_flags,
            commands::download_and_install_ollama,
            commands::check_models_ready,
            commands::get_cognitive_runtime_state,
            commands::transition_cognitive_runtime_state,
            commands::append_cognitive_doc_version,
            commands::list_cognitive_doc_versions,
            commands::get_latest_cognitive_doc_version,
            commands::list_cognitive_doc_nodes,
            commands::read_cognitive_doc_context_slice,
            commands::clear_cognitive_doc_versions,
            commands::apply_model_profile,
            commands::pull_and_create_models,
            commands::check_model_upgrades,
            commands::upgrade_model,
            commands::restart_app,
            commands::open_modelfiles_folder,
            commands::open_user_persona_prompt,
            commands::get_core_persona_prompt,
            commands::get_user_persona_prompt,
            commands::save_user_persona_prompt,
            commands::pick_repo_folder,
            commands::scan_repo_entries,
            commands::read_repo_entry_excerpt,
            commands::fs_list_dir,
            commands::fs_read_text,
            commands::fs_write_text,
            commands::fs_delete_path,
            commands::fs_move_path,
            commands::fs_make_dir,
            commands::clone_repo_into_folder,
            commands::update_repo_from_remote,
            commands::install_repo_dependencies,
            commands::network_lookup,
            commands::network_search,
            commands::get_server_status,
            commands::start_local_ollama,
            commands::test_network_search,
            commands::weather_lookup,
            commands::uv_lookup,
            commands::get_repo_project_store,
            commands::save_repo_project_store,
            commands::capture_project_checkpoint,
            commands::list_project_checkpoints,
            commands::restore_project_checkpoint,
            commands::read_project_dataweb,
            commands::write_project_dataweb,
            commands::open_project_dataweb,
            commands::read_repo_dataweb,
            commands::write_repo_dataweb,
            commands::open_repo_dataweb,
            commands::read_universal_dataweb,
            commands::write_universal_dataweb,
            commands::open_universal_dataweb,
            commands::dataweb_remember,
            commands::dataweb_recall,
            commands::dataweb_stats,
            commands::detect_hardware_profile,
                    commands::list_modelfiles,
                    commands::read_modelfile_params,
                    commands::read_modelfile_data,
                    commands::save_modelfile_params,
                    commands::save_modelfile_data,
                    commands::get_model_config,
                    commands::save_model_config,
                    commands::create_custom_modelfile,
                    commands::delete_custom_modelfile,
                    commands::get_modelfiles_dir_path,
                    commands::list_windows,
                    commands::launch_desktop_item,
                    commands::focus_window_by_title,
                    commands::check_gpu_available,
                    commands::get_system_stats,
                    commands::take_screenshot,
                    commands::take_window_screenshot,
                    commands::launch_mcp_server,
                    commands::stop_mcp_server,
                    commands::connect_mcp_server,
                    commands::mcp_list_tools,
                    commands::mcp_call_tool,
                    commands::inspect_project_bridge_capabilities,
                    commands::ssh_tool_call,
                    commands::start_godot_log_watcher,
                    commands::stop_godot_log_watcher,
                    commands::submit_turn,
                    commands::speech::speech_status,
                    commands::speech::speech_prepare,
                    commands::speech::speech_transcribe,
                    commands::resolve_permission,
                    commands::cancel_agent_turn,
                    commands::get_agent_task,
                    commands::record_research_feedback,
                    commands::clear_research_learning,
                    commands::get_agent_proficiency,
                    commands::get_agent_telemetry,
                    commands::get_tool_catalog,
                    commands::ping_tool,
                    commands::controller_server::get_controller_status,
                    commands::controller_server::start_controller_server,
                    commands::controller_server::stop_controller_server,
                    commands::controller_server::get_controller_token,
                    commands::controller_server::controller_frontend_ready,
                    commands::controller_server::rotate_controller_token,
                    commands::controller_server::rotate_controller_pin,
                    ollama_discovery::list_ollama_models,
                    ollama_discovery::pull_ollama_model,
                    ollama_discovery::restart_ollama_server,
                    commands::get_profile_blueprint,
                    commands::get_recommended_model_params,
                    model_catalog::get_model_catalog,
                    model_catalog::get_runtime_aware_recommendations,
                    sidecars::get_sidecar_config,
                    sidecars::save_sidecar_config,
                    sidecars::get_zoo_sidecar_preset,
                    sidecars::probe_sidecar_health,
                    qdrant_memory::get_dataweb_qdrant_status,
                    qdrant_memory::sync_local_datawebs_to_qdrant,
                    qdrant_codebase::index_repo_codebase,
                    qdrant_codebase::clear_repo_codebase_index,
                    qdrant_codebase::get_codebase_index_status,
                    trudge_runner::trudge_get_active_run,
                    trudge_runner::trudge_classify_prompt,
                    trudge_runner::trudge_resume_run,
                    trudge_runner::trudge_cancel_run,
                    trudge_runner::trudge_list_adaptation_notes,
                    trudge_runner::trudge_clear_adaptation_note,
                    irisweb_graph::irisweb_get_stats,
                    irisweb_graph::irisweb_list_nodes,
                    irisweb_graph::irisweb_upsert_node,
                    irisweb_graph::irisweb_apply_correction,
                    irisweb_graph::irisweb_export_snapshot,
                    irisweb_graph::irisweb_import_snapshot,
                    irisweb_graph::irisweb_rebuild_qdrant_index,
                    irisweb_graph::irisweb_hybrid_query,
                    self_edit_sandbox::self_edit_create_worktree,
                    self_edit_sandbox::self_edit_inspect_diff,
                    self_edit_sandbox::self_edit_run_gates,
                    self_edit_sandbox::self_edit_cleanup_worktree,
                    runtime_manager::scan_installed_runtimes,
                    runtime_manager::install_runtime,
                    runtime_manager::uninstall_runtime,
                    runtime_manager::start_runtime,
                    runtime_manager::stop_runtime,
                    runtime_manager::download_catalog_model,
                    runtime_manager::get_hardware_recommendations,
                    runtime_manager::basalt_trim,
                    runtime_manager::basalt_pause,
                    runtime_manager::basalt_wake,
                    commands::probe_openai_provider_health,
                    commands::discover_openai_provider_models,
                    project_map::get_project_map,
                    commands::generate_suggested_prompts,
                    roles::list_roles,
                    roles::save_custom_role,
                    roles::delete_custom_role,
                    companion_store::get_companion_profile,
                    companion_store::save_companion_profile,
                    companion_store::save_companion_avatar,
                    companion_store::delete_companion_avatar,
                    commands::list_paired_devices,
                    commands::upsert_paired_device,
                    commands::remove_paired_device,
                    commands::probe_peer_card,
                    commands::probe_paired_device,
                    commands::discover_local_iris_peers,
                    commands::probe_all_paired_devices,
                    commands::fetch_peer_snapshot_cmd,
                    commands::list_peer_work_queue,
                    commands::enqueue_peer_work_item,
                    commands::reorder_peer_work_queue,
                    commands::update_peer_work_status,
                    commands::generate_companion_quip,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}


