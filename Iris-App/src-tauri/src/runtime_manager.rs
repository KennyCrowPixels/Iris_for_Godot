use std::process::{Command, Stdio};
use sysinfo::System;

/// Create a background command that runs without blocking the UI.
/// On Windows, this hides the console window.
pub(super) fn background_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
  let mut command = Command::new(program);
  command.stdin(Stdio::null());
  #[cfg(target_os = "windows")]
  {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
  }
  command
}

/// Resolve the Ollama base URL for this install: the per-model-config override when set,
/// otherwise the local default. Used by every chat/model call so a remote or custom
/// Ollama host can be configured without recompiling.
pub(super) fn ollama_base_url(app: &tauri::AppHandle) -> String {
  let config = crate::commands::read_model_config(app);
  config.ollama_base_url.as_deref()
    .map(str::trim).filter(|url| !url.is_empty())
    .map(str::to_string)
    .unwrap_or_else(|| OLLAMA_BASE.to_string())
}

/// How many model slots Ollama should keep resident, by total RAM. Forcing a single slot on a
/// 64 GB Apple Silicon machine evicts the organizer/coder/summarizer after every call and makes
/// every turn pay a multi-second cold load.
pub(super) fn ollama_max_loaded_models() -> &'static str {
  let mut system = System::new();
  system.refresh_memory();
  let gib = system.total_memory() / (1024 * 1024 * 1024);
  if gib >= 32 { "3" } else if gib >= 16 { "2" } else { "1" }
}

/// Extra Ollama server environment for high-RAM machines: keep models warm for 30 minutes and
/// keep the KV cache warm so repeated turns hit a hot context.
pub(super) fn ollama_server_env(command: &mut std::process::Command) -> &mut std::process::Command {
  let mut system = System::new();
  system.refresh_memory();
  let gib = system.total_memory() / (1024 * 1024 * 1024);
  command.env("OLLAMA_MAX_LOADED_MODELS", ollama_max_loaded_models());
  if gib >= 32 {
    command.env("OLLAMA_KEEP_ALIVE", "30m");
    command.env("OLLAMA_KV_CACHE_POLICY", "warm");
  }
  command
}

/// Resolve the Ollama executable path across platforms.
pub(super) fn resolve_ollama_executable() -> String {
  if cfg!(target_os = "macos") {
    if let Some(path) = crate::platform_macos::ollama_candidates(dirs::home_dir()).into_iter().find(|path| path.exists()) {
      return path.to_string_lossy().to_string();
    }
  }
  if cfg!(target_os = "windows") {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
      let p = std::path::Path::new(&local)
        .join("Programs")
        .join("Ollama")
        .join("ollama.exe");
      if p.exists() {
        return p.to_string_lossy().to_string();
      }
    }
  }
  "ollama".to_string()
}

pub(crate) const OLLAMA_BASE: &str = "http://127.0.0.1:11434";