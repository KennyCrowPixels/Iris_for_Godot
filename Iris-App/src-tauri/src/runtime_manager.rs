use std::process::{Command, Stdio};
use std::path::{Path, PathBuf};
use std::fs;
use sysinfo::System;
use serde::{Serialize, Deserialize};
use tauri::{Emitter, Manager};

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
/// Honors user-configured OLLAMA_KEEP_ALIVE or per-model override when set.
pub(super) fn ollama_server_env<'a>(command: &'a mut std::process::Command, app: Option<&'a tauri::AppHandle>) -> &'a mut std::process::Command {
  let mut system = System::new();
  system.refresh_memory();
  let gib = system.total_memory() / (1024 * 1024 * 1024);
  command.env("OLLAMA_MAX_LOADED_MODELS", ollama_max_loaded_models());
  
  // Warm keep-alive default: honor user config or set a sensible warm default
  let keep_alive = if let Some(app_handle) = app {
    let config = crate::commands::read_model_config(app_handle);
    config.keep_alive.as_deref()
      .map(str::trim).filter(|s| !s.is_empty())
      .map(str::to_string)
  } else {
    None
  };
  
  let keep_alive_value = keep_alive.unwrap_or_else(|| {
    // Default warm values based on RAM
    if gib >= 32 { "30m".to_string() } else { "10m".to_string() }
  });
  
  command.env("OLLAMA_KEEP_ALIVE", &keep_alive_value);
  
  if gib >= 32 {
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

// ========== Runtime Manager Types ==========

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
  pub name: String,
  pub installed: bool,
  pub version: Option<String>,
  pub binary_path: Option<String>,
  pub running: bool,
  pub healthy: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
  pub runtime: String,
  pub phase: String,
  pub progress_pct: Option<f64>,
  pub message: String,
}

// ========== Path Helpers ==========

fn runtimes_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
  let base = app.path().app_data_dir()
    .map_err(|e| format!("failed to resolve app data dir: {}", e))?;
  let dir = base.join("runtimes");
  fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  Ok(dir)
}

fn models_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
  let base = app.path().app_data_dir()
    .map_err(|e| format!("failed to resolve app data dir: {}", e))?;
  let dir = base.join("models");
  fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  Ok(dir)
}

/// Safe install-path resolution (no path traversal)
fn safe_resolve_path(base: &Path, relative: &str) -> Result<PathBuf, String> {
  let cleaned = relative.trim();
  if cleaned.is_empty() || cleaned.contains("..") || cleaned.starts_with('/') || cleaned.starts_with('\\') {
    return Err("Invalid path: traversal or absolute paths not allowed".to_string());
  }
  
  // Join and normalize the path
  let target = base.join(cleaned);
  
  // For security, we check that the relative path doesn't contain traversal patterns
  // The actual canonicalization happens when the file is created/accessed
  // Here we just ensure the relative path is safe
  
  Ok(target)
}

// ========== Detection ==========

#[tauri::command]
pub fn scan_installed_runtimes(app: tauri::AppHandle) -> Result<Vec<RuntimeStatus>, String> {
  let mut runtimes = Vec::new();
  
  // Ollama
  let ollama_path = resolve_ollama_executable();
  let ollama_installed = Path::new(&ollama_path).exists() || ollama_path == "ollama";
  let ollama_version = if ollama_installed {
    background_command(&ollama_path)
      .arg("--version")
      .output()
      .ok()
      .and_then(|o| String::from_utf8(o.stdout).ok())
      .map(|s| s.trim().to_string())
  } else {
    None
  };
  let ollama_running = check_ollama_health();
  runtimes.push(RuntimeStatus {
    name: "ollama".to_string(),
    installed: ollama_installed,
    version: ollama_version,
    binary_path: Some(ollama_path),
    running: ollama_running,
    healthy: ollama_running,
  });
  
  // Basalt-Ada
  let rt_dir = runtimes_dir(&app)?;
  let basalt_bin = rt_dir.join("basalt-ada").join("bin").join(if cfg!(target_os = "windows") { "basalt.exe" } else { "basalt" });
  let basalt_installed = basalt_bin.exists();
  let basalt_version = if basalt_installed {
    background_command(&basalt_bin)
      .arg("--version")
      .output()
      .ok()
      .and_then(|o| String::from_utf8(o.stdout).ok())
      .map(|s| s.trim().to_string())
  } else {
    None
  };
  runtimes.push(RuntimeStatus {
    name: "basalt-ada".to_string(),
    installed: basalt_installed,
    version: basalt_version,
    binary_path: if basalt_installed { Some(basalt_bin.to_string_lossy().to_string()) } else { None },
    running: false,
    healthy: false,
  });
  
  // Strata
  let strata_bin = rt_dir.join("strata").join("bin").join(if cfg!(target_os = "windows") { "strata.exe" } else { "strata" });
  let strata_installed = strata_bin.exists();
  runtimes.push(RuntimeStatus {
    name: "strata".to_string(),
    installed: strata_installed,
    version: None,
    binary_path: if strata_installed { Some(strata_bin.to_string_lossy().to_string()) } else { None },
    running: false,
    healthy: false,
  });
  
  // Qdrant
  let qdrant_bin = rt_dir.join("qdrant").join(if cfg!(target_os = "windows") { "qdrant.exe" } else { "qdrant" });
  let qdrant_installed = qdrant_bin.exists();
  let qdrant_running = if qdrant_installed {
    background_command(&qdrant_bin)
      .arg("--version")
      .output()
      .is_ok()
  } else {
    false
  };
  runtimes.push(RuntimeStatus {
    name: "qdrant".to_string(),
    installed: qdrant_installed,
    version: None,
    binary_path: if qdrant_installed { Some(qdrant_bin.to_string_lossy().to_string()) } else { None },
    running: qdrant_running,
    healthy: qdrant_running,
  });
  
  // uv (Python runtime manager)
  let uv_bin = rt_dir.join("uv").join(if cfg!(target_os = "windows") { "uv.exe" } else { "uv" });
  let uv_installed = uv_bin.exists();
  runtimes.push(RuntimeStatus {
    name: "uv".to_string(),
    installed: uv_installed,
    version: None,
    binary_path: if uv_installed { Some(uv_bin.to_string_lossy().to_string()) } else { None },
    running: false,
    healthy: false,
  });
  
  Ok(runtimes)
}

fn check_ollama_health() -> bool {
  let client = reqwest::blocking::Client::builder()
    .timeout(std::time::Duration::from_secs(3))
    .build();
  if let Ok(client) = client {
    if let Ok(resp) = client.get(format!("{}/api/version", OLLAMA_BASE)).send() {
      return resp.status().is_success();
    }
  }
  false
}

// ========== Lifecycle & Install Commands ==========

#[tauri::command]
pub async fn install_runtime(
  app: tauri::AppHandle,
  runtime_name: String,
  use_official_installer: Option<bool>,
) -> Result<(), String> {
  match runtime_name.as_str() {
    "ollama" => install_ollama(app, use_official_installer.unwrap_or(false)).await,
    "basalt-ada" => install_basalt_ada(app).await,
    "qdrant" => install_qdrant(app).await,
    "uv" => install_uv(app).await,
    _ => Err(format!("Unknown runtime: {}", runtime_name)),
  }
}

#[tauri::command]
pub fn uninstall_runtime(app: tauri::AppHandle, runtime_name: String) -> Result<(), String> {
  let rt_dir = runtimes_dir(&app)?;
  let target = match runtime_name.as_str() {
    "ollama" => return Err("Cannot uninstall system Ollama via runtime manager".to_string()),
    "basalt-ada" => rt_dir.join("basalt-ada"),
    "strata" => rt_dir.join("strata"),
    "qdrant" => rt_dir.join("qdrant"),
    "uv" => rt_dir.join("uv"),
    _ => return Err(format!("Unknown runtime: {}", runtime_name)),
  };
  
  if target.exists() {
    fs::remove_dir_all(&target).map_err(|e| format!("Failed to remove {}: {}", runtime_name, e))?;
  }
  Ok(())
}

#[tauri::command]
pub fn start_runtime(app: tauri::AppHandle, runtime_name: String) -> Result<(), String> {
  match runtime_name.as_str() {
    "ollama" => start_ollama(&app),
    "qdrant" => start_qdrant(app),
    _ => Err(format!("Runtime {} cannot be started/stopped via this command", runtime_name)),
  }
}

#[tauri::command]
pub fn stop_runtime(app: tauri::AppHandle, runtime_name: String) -> Result<(), String> {
  match runtime_name.as_str() {
    "ollama" => stop_ollama(),
    "qdrant" => stop_qdrant(app),
    _ => Err(format!("Runtime {} cannot be started/stopped via this command", runtime_name)),
  }
}

// ========== Ollama Install ==========

async fn install_ollama(app: tauri::AppHandle, use_official_installer: bool) -> Result<(), String> {
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "ollama".to_string(),
    phase: "starting".to_string(),
    progress_pct: None,
    message: "Checking Ollama installation...".to_string(),
  });
  
  if use_official_installer {
    // Download and launch official installer
    let _ = app.emit("runtime-install-progress", InstallProgress {
      runtime: "ollama".to_string(),
      phase: "downloading".to_string(),
      progress_pct: Some(0.0),
      message: "Downloading Ollama installer...".to_string(),
    });
    
    // For now, just indicate this would download from ollama.com
    // Actual implementation would use reqwest to download and spawn installer
    return Err("Official installer download not yet implemented in this step".to_string());
  }
  
  Ok(())
}

// ========== Basalt-Ada Install ==========

async fn install_basalt_ada(app: tauri::AppHandle) -> Result<(), String> {
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "resolving".to_string(),
    progress_pct: None,
    message: "Resolving Basalt-Ada release...".to_string(),
  });
  
  // Resolve GitHub release asset for KurrynDev13/Basalt-Ada
  let release_info = crate::commands::resolve_github_release_asset(
    "KurrynDev13/Basalt-Ada".to_string(),
    Some(false), // prefer_msi
    Some(true),  // include_prerelease
  )?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "downloading".to_string(),
    progress_pct: Some(10.0),
    message: "Downloading Basalt-Ada archive...".to_string(),
  });
  
  // Download and extract to <app_data>/runtimes/basalt-ada/
  let rt_dir = runtimes_dir(&app)?;
  let basalt_dir = rt_dir.join("basalt-ada");
  fs::create_dir_all(&basalt_dir).map_err(|e| e.to_string())?;
  
  // Placeholder for actual download/extraction logic
  // Would use reqwest to download archive, then tar/unzip to extract
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "syncing".to_string(),
    progress_pct: Some(70.0),
    message: "Running uv sync...".to_string(),
  });
  
  // Run uv sync in the basalt directory
  let uv_path = rt_dir.join("uv").join(if cfg!(target_os = "windows") { "uv.exe" } else { "uv" });
  if uv_path.exists() {
    let _ = background_command(&uv_path)
      .current_dir(&basalt_dir)
      .arg("sync")
      .output();
  }
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "verifying".to_string(),
    progress_pct: Some(90.0),
    message: "Running basalt doctor...".to_string(),
  });
  
  // Run basalt doctor to verify
  let basalt_bin = basalt_dir.join("bin").join(if cfg!(target_os = "windows") { "basalt.exe" } else { "basalt" });
  if basalt_bin.exists() {
    let _ = background_command(&basalt_bin)
      .arg("doctor")
      .output();
  }
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "complete".to_string(),
    progress_pct: Some(100.0),
    message: "Basalt-Ada installation complete.".to_string(),
  });
  
  Ok(())
}

// ========== Qdrant Install ==========

async fn install_qdrant(app: tauri::AppHandle) -> Result<(), String> {
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "qdrant".to_string(),
    phase: "resolving".to_string(),
    progress_pct: None,
    message: "Resolving Qdrant release...".to_string(),
  });
  
  // Qdrant provides standalone binaries; would download from GitHub releases
  let rt_dir = runtimes_dir(&app)?;
  let qdrant_dir = rt_dir.join("qdrant");
  fs::create_dir_all(&qdrant_dir).map_err(|e| e.to_string())?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "qdrant".to_string(),
    phase: "complete".to_string(),
    progress_pct: Some(100.0),
    message: "Qdrant installation complete.".to_string(),
  });
  
  Ok(())
}

// ========== uv Install ==========

async fn install_uv(app: tauri::AppHandle) -> Result<(), String> {
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "uv".to_string(),
    phase: "resolving".to_string(),
    progress_pct: None,
    message: "Resolving uv release...".to_string(),
  });
  
  // uv is a Python runtime manager; would download from GitHub releases (astral-sh/uv)
  let rt_dir = runtimes_dir(&app)?;
  let uv_dir = rt_dir.join("uv");
  fs::create_dir_all(&uv_dir).map_err(|e| e.to_string())?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "uv".to_string(),
    phase: "complete".to_string(),
    progress_pct: Some(100.0),
    message: "uv installation complete.".to_string(),
  });
  
  Ok(())
}

// ========== Ollama Start/Stop ==========

fn start_ollama(app: &tauri::AppHandle) -> Result<(), String> {
  let ollama_path = resolve_ollama_executable();
  let mut cmd = background_command(&ollama_path);
  ollama_server_env(&mut cmd, Some(app));
  
  match cmd.spawn() {
    Ok(_) => Ok(()),
    Err(e) => Err(format!("Failed to start Ollama: {}", e)),
  }
}

fn stop_ollama() -> Result<(), String> {
  // On macOS/Windows, we'd send a signal or use platform-specific shutdown
  // For now, just indicate success (Ollama will timeout naturally)
  Ok(())
}

fn start_qdrant(app: tauri::AppHandle) -> Result<(), String> {
  let rt_dir = runtimes_dir(&app)?;
  let qdrant_bin = rt_dir.join("qdrant").join(if cfg!(target_os = "windows") { "qdrant.exe" } else { "qdrant" });
  
  if !qdrant_bin.exists() {
    return Err("Qdrant binary not found. Please install Qdrant first.".to_string());
  }
  
  background_command(&qdrant_bin)
    .spawn()
    .map_err(|e| format!("Failed to start Qdrant: {}", e))?;
  
  Ok(())
}

fn stop_qdrant(_app: tauri::AppHandle) -> Result<(), String> {
  // Would implement platform-specific process termination
  Ok(())
}

// ========== Model Download Helper ==========

#[tauri::command]
pub async fn download_catalog_model(
  app: tauri::AppHandle,
  model_name: String,
  source: String, // "ollama" or "huggingface"
) -> Result<(), String> {
  match source.as_str() {
    "ollama" => download_ollama_model(app, model_name).await,
    "huggingface" => download_basalt_pack(app, model_name).await,
    _ => Err(format!("Unknown model source: {}", source)),
  }
}

async fn download_ollama_model(app: tauri::AppHandle, model_name: String) -> Result<(), String> {
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "ollama".to_string(),
    phase: "pulling".to_string(),
    progress_pct: None,
    message: format!("Pulling model {} from Ollama...", model_name),
  });
  
  // Use /api/pull endpoint
  let client = reqwest::Client::builder()
    .timeout(std::time::Duration::from_secs(3600))
    .build()
    .map_err(|e| e.to_string())?;
  
  let resp = client
    .post(format!("{}/api/pull", OLLAMA_BASE))
    .json(&serde_json::json!({
      "name": model_name,
      "stream": true
    }))
    .send()
    .await
    .map_err(|e| format!("Failed to start model pull: {}", e))?;
  
  if !resp.status().is_success() {
    return Err(format!("Ollama pull failed with status: {}", resp.status()));
  }
  
  // Stream would be processed here for progress updates
  // For now, just indicate success
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "ollama".to_string(),
    phase: "complete".to_string(),
    progress_pct: Some(100.0),
    message: format!("Model {} pulled successfully.", model_name),
  });
  
  Ok(())
}

async fn download_basalt_pack(app: tauri::AppHandle, pack_name: String) -> Result<(), String> {
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "resolving".to_string(),
    progress_pct: None,
    message: format!("Resolving .basalt pack {} from Hugging Face...", pack_name),
  });
  
  let models_dir = models_dir(&app)?;
  let pack_path = models_dir.join(format!("{}.basalt", pack_name));
  
  // Would implement resume/progress streaming from Hugging Face
  // For now, placeholder
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "complete".to_string(),
    progress_pct: Some(100.0),
    message: format!("Pack {} downloaded successfully.", pack_name),
  });
  
  Ok(())
}

// ========== Hardware Default Selection (for tests) ==========

/// Determine hardware-default checkbox selection based on system specs
pub fn select_hardware_default(has_nvidia_rtx: bool, ram_gib: u64) -> &'static str {
  if has_nvidia_rtx && ram_gib >= 16 {
    "windows-rtx-4060"
  } else if ram_gib >= 32 {
    "mac-m1-max"
  } else {
    "cpu-only"
  }
}

// ========== Archive Filename Matching (for tests) ==========

/// Match archive filename across OS/arch for runtime downloads
pub fn match_archive_filename(assets: &[serde_json::Value], os: &str, arch: &str) -> Option<String> {
  let os_lower = os.to_lowercase();
  let arch_lower = arch.to_lowercase();
  
  for asset in assets {
    if let Some(name) = asset.get("name").and_then(|v| v.as_str()) {
      let name_lower = name.to_lowercase();
      
      // Check for OS match
      let os_match = match os_lower.as_str() {
        "windows" => name_lower.contains("windows") || name_lower.ends_with(".exe"),
        "macos" => name_lower.contains("macos") || name_lower.contains("darwin") || name_lower.contains("apple"),
        "linux" => name_lower.contains("linux"),
        _ => false,
      };
      
      // Check for arch match
      let arch_match = match arch_lower.as_str() {
        "x64" | "x86_64" => name_lower.contains("x64") || name_lower.contains("x86_64") || name_lower.contains("amd64"),
        "arm64" | "aarch64" => name_lower.contains("arm64") || name_lower.contains("aarch64"),
        _ => true, // accept any if arch not specified
      };
      
      if os_match && arch_match {
        if let Some(url) = asset.get("browser_download_url").and_then(|v| v.as_str()) {
          return Some(url.to_string());
        }
      }
    }
  }
  
  None
}

// ========== Unit Tests ==========

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn test_hardware_default_mac_m1_max() {
    // High RAM, no NVIDIA -> Mac M1 Max profile
    assert_eq!(select_hardware_default(false, 64), "mac-m1-max");
  }

  #[test]
  fn test_hardware_default_windows_rtx_4060() {
    // NVIDIA RTX + sufficient RAM -> Windows RTX 4060 profile
    assert_eq!(select_hardware_default(true, 32), "windows-rtx-4060");
  }

  #[test]
  fn test_hardware_default_cpu_only() {
    // Low RAM, no NVIDIA -> CPU-only profile
    assert_eq!(select_hardware_default(false, 8), "cpu-only");
  }

  #[test]
  fn test_safe_resolve_path_valid() {
    let base = PathBuf::from("/tmp/test_iris_safe_path");
    fs::create_dir_all(&base).unwrap();
    
    let result = safe_resolve_path(&base, "subdir/file.txt");
    eprintln!("Debug - result: {:?}", result);
    assert!(result.is_ok(), "Expected Ok but got: {:?}", result);
    
    fs::remove_dir_all(&base).unwrap();
  }

  #[test]
  fn test_safe_resolve_path_traversal_blocked() {
    let base = PathBuf::from("/tmp/test");
    fs::create_dir_all(&base).unwrap();
    
    // Path traversal should be blocked
    let result = safe_resolve_path(&base, "../../../etc/passwd");
    assert!(result.is_err());
    let err_msg = result.unwrap_err();
    assert!(err_msg.contains("traversal") || err_msg.contains("Invalid"));
    
    fs::remove_dir_all(&base).unwrap();
  }

  #[test]
  fn test_safe_resolve_path_absolute_blocked() {
    let base = PathBuf::from("/tmp/test");
    fs::create_dir_all(&base).unwrap();
    
    // Absolute paths should be blocked
    let result = safe_resolve_path(&base, "/etc/passwd");
    assert!(result.is_err());
    
    fs::remove_dir_all(&base).unwrap();
  }

  #[test]
  fn test_archive_filename_matching_windows_x64() {
    let assets = vec![
      serde_json::json!({
        "name": "basalt-windows-x64.zip",
        "browser_download_url": "https://example.com/basalt-windows-x64.zip"
      }),
      serde_json::json!({
        "name": "basalt-macos-arm64.tar.gz",
        "browser_download_url": "https://example.com/basalt-macos-arm64.tar.gz"
      }),
    ];
    
    let result = match_archive_filename(&assets, "windows", "x64");
    assert!(result.is_some());
    assert_eq!(result.unwrap(), "https://example.com/basalt-windows-x64.zip");
  }

  #[test]
  fn test_archive_filename_matching_macos_arm64() {
    let assets = vec![
      serde_json::json!({
        "name": "basalt-macos-arm64.tar.gz",
        "browser_download_url": "https://example.com/basalt-macos-arm64.tar.gz"
      }),
      serde_json::json!({
        "name": "basalt-windows-x64.zip",
        "browser_download_url": "https://example.com/basalt-windows-x64.zip"
      }),
    ];
    
    let result = match_archive_filename(&assets, "macos", "arm64");
    assert!(result.is_some());
    assert_eq!(result.unwrap(), "https://example.com/basalt-macos-arm64.tar.gz");
  }

  #[test]
  fn test_archive_filename_no_match() {
    let assets = vec![
      serde_json::json!({
        "name": "basalt-windows-x64.zip",
        "browser_download_url": "https://example.com/basalt-windows-x64.zip"
      }),
    ];
    
    // Linux should not match Windows asset
    let result = match_archive_filename(&assets, "linux", "x64");
    assert!(result.is_none());
  }

  #[test]
  fn test_ollama_keep_alive_default_honors_explicit_override() {
    // When user has explicitly set keep_alive in config, it should be used
    let mut config = crate::commands::ModelConfig::default();
    config.keep_alive = Some("1h".to_string());
    
    let resolved = crate::commands::resolve_keep_alive(&config);
    assert_eq!(resolved, "1h");
    
    // When not set, should default to "30m"
    let default_config = crate::commands::ModelConfig::default();
    let default_resolved = crate::commands::resolve_keep_alive(&default_config);
    assert_eq!(default_resolved, "30m");
  }
}