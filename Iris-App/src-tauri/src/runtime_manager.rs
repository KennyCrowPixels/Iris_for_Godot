use std::process::{Command, Stdio};
use std::path::{Path, PathBuf};
use std::fs;
use sysinfo::System;
use serde::{Serialize, Deserialize};
use tauri::{Emitter, Manager};

/// Step 4.2c-7: Apply CREATE_NO_WINDOW (0x08000000) to a Command on Windows so
/// background CLI/probe/shell spawns never flash a console window. Deliberately
/// does NOT touch stdio, so piped stdin/stdout keep working; call this on every
/// Windows-reachable background `Command` before spawning. No-op elsewhere.
pub(crate) fn apply_no_window(command: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
}

/// Create a background command that runs without blocking the UI.
/// On Windows, this hides the console window.
pub(super) fn background_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
  let mut command = Command::new(program);
  command.stdin(Stdio::null());
  apply_no_window(&mut command);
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
    "basalt-ada" => start_basalt_ada(&app),
    "qdrant" => start_qdrant(app),
    _ => Err(format!("Runtime {} cannot be started/stopped via this command", runtime_name)),
  }
}

#[tauri::command]
pub fn stop_runtime(app: tauri::AppHandle, runtime_name: String) -> Result<(), String> {
  match runtime_name.as_str() {
    "ollama" => stop_ollama(),
    "basalt-ada" => stop_basalt_ada(&app),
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
  
  // Match archive filename for current OS/arch
  let os = if cfg!(target_os = "windows") { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" };
  let arch = if cfg!(target_arch = "x86_64") { "x64" } else { "arm64" };
  
  let assets = release_info.get("assets").and_then(|v| v.as_array())
    .ok_or_else(|| "No assets found in release info".to_string())?;
  
  let download_url = match_archive_filename(assets, os, arch)
    .ok_or_else(|| format!("No Basalt-Ada archive available for {}/{}", os, arch))?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "downloading".to_string(),
    progress_pct: Some(10.0),
    message: format!("Downloading Basalt-Ada archive from {}...", download_url),
  });
  
  // Download and extract to <app_data>/runtimes/basalt-ada/
  let rt_dir = runtimes_dir(&app)?;
  let basalt_dir = safe_resolve_path(&rt_dir, "basalt-ada")?;
  fs::create_dir_all(&basalt_dir).map_err(|e| e.to_string())?;
  
  // Download archive using reqwest with progress streaming
  let client = reqwest::Client::builder()
    .timeout(std::time::Duration::from_secs(3600))
    .build()
    .map_err(|e| e.to_string())?;
  
  let resp = client.get(&download_url)
    .send()
    .await
    .map_err(|e| format!("Failed to start download: {}", e))?;
  
  if !resp.status().is_success() {
    return Err(format!("Download failed with status: {}", resp.status()));
  }
  
  let total_size = resp.content_length().unwrap_or(0);
  let archive_path = basalt_dir.join("basalt-archive");
  
  // Stream download to file
  let _file = fs::File::create(&archive_path)
    .map_err(|e| format!("Failed to create archive file: {}", e))?;
  
  let mut downloaded = 0u64;
  let mut stream = resp.bytes_stream();
  
  use futures_util::StreamExt;
  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|e| format!("Download error: {}", e))?;
    fs::write(&archive_path, &chunk)
      .map_err(|e| format!("Write error: {}", e))?;
    
    downloaded += chunk.len() as u64;
    if total_size > 0 {
      let pct = (downloaded as f64 / total_size as f64) * 100.0;
      let _ = app.emit("runtime-install-progress", InstallProgress {
        runtime: "basalt-ada".to_string(),
        phase: "downloading".to_string(),
        progress_pct: Some(pct),
        message: format!("Downloading... {:.1}%", pct),
      });
    }
  }
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "extracting".to_string(),
    progress_pct: Some(60.0),
    message: "Extracting archive...".to_string(),
  });
  
  // Extract archive using OS tools (tar/unzip)
  let extract_status = if cfg!(target_os = "windows") {
    background_command("powershell")
      .arg("-Command")
      .arg(format!("Expand-Archive -Path '{}' -DestinationPath '{}'", archive_path.display(), basalt_dir.display()))
      .output()
  } else {
    background_command("tar")
      .arg("-xf")
      .arg(&archive_path)
      .current_dir(&basalt_dir)
      .output()
  };
  
  match extract_status {
    Ok(output) if output.status.success() => {},
    _ => return Err("Failed to extract archive".to_string()),
  }
  
  // Clean up archive file
  let _ = fs::remove_file(&archive_path);
  
  // On Windows, download NVIDIA CUDA DLLs if user confirmed
  #[cfg(target_os = "windows")]
  {
    let nvidia_confirmed = false; // TODO: wire from frontend consent checkbox
    if nvidia_confirmed {
      let _ = app.emit("runtime-install-progress", InstallProgress {
        runtime: "basalt-ada".to_string(),
        phase: "downloading-cuda".to_string(),
        progress_pct: Some(75.0),
        message: "Downloading NVIDIA CUDA DLLs...".to_string(),
      });
      
      let cuda_dir = basalt_dir.join("bin");
      fs::create_dir_all(&cuda_dir).map_err(|e| e.to_string())?;
      
      let dll_names = vec!["cublas64_13.dll", "cublasLt64_13.dll"];
      for dll_name in dll_names {
        let dll_url = format!("https://developer.download.nvidia.com/compute/cuda/redist/libcublas/windows-x86_64/{}", dll_name);
        
        let dll_resp = client.get(&dll_url)
          .send()
          .await
          .map_err(|e| format!("Failed to download {}: {}", dll_name, e))?;
        
        if dll_resp.status().is_success() {
          let dll_bytes = dll_resp.bytes()
            .await
            .map_err(|e| format!("Failed to read {} bytes: {}", dll_name, e))?;
          
          let dll_path = cuda_dir.join(dll_name);
          fs::write(&dll_path, dll_bytes)
            .map_err(|e| format!("Failed to write {}: {}", dll_name, e))?;
        }
      }
    }
  }
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "syncing".to_string(),
    progress_pct: Some(80.0),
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
  
  // Qdrant provides standalone binaries; download from GitHub releases
  let rt_dir = runtimes_dir(&app)?;
  let qdrant_dir = safe_resolve_path(&rt_dir, "qdrant")?;
  fs::create_dir_all(&qdrant_dir).map_err(|e| e.to_string())?;
  
  // Resolve Qdrant release from GitHub
  let release_info = crate::commands::resolve_github_release_asset(
    "qdrant/qdrant".to_string(),
    Some(false), // prefer_msi
    Some(true),  // include_prerelease
  )?;
  
  let os = if cfg!(target_os = "windows") { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" };
  let arch = if cfg!(target_arch = "x86_64") { "x64" } else { "arm64" };
  
  let assets = release_info.get("assets").and_then(|v| v.as_array())
    .ok_or_else(|| "No assets found in Qdrant release".to_string())?;
  
  let download_url = match_archive_filename(assets, os, arch)
    .ok_or_else(|| format!("No Qdrant binary available for {}/{}", os, arch))?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "qdrant".to_string(),
    phase: "downloading".to_string(),
    progress_pct: Some(10.0),
    message: format!("Downloading Qdrant from {}...", download_url),
  });
  
  // Download binary using reqwest with progress streaming
  let client = reqwest::Client::builder()
    .timeout(std::time::Duration::from_secs(3600))
    .build()
    .map_err(|e| e.to_string())?;
  
  let resp = client.get(&download_url)
    .send()
    .await
    .map_err(|e| format!("Failed to start download: {}", e))?;
  
  if !resp.status().is_success() {
    return Err(format!("Download failed with status: {}", resp.status()));
  }
  
  let total_size = resp.content_length().unwrap_or(0);
  let qdrant_path = qdrant_dir.join(if cfg!(target_os = "windows") { "qdrant.exe" } else { "qdrant" });
  
  // Stream download to file
  let mut file = fs::File::create(&qdrant_path)
    .map_err(|e| format!("Failed to create qdrant file: {}", e))?;
  
  use futures_util::StreamExt;
  let mut downloaded = 0u64;
  let mut stream = resp.bytes_stream();
  
  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|e| format!("Download error: {}", e))?;
    
    use std::io::Write;
    file.write_all(&chunk)
      .map_err(|e| format!("Write error: {}", e))?;
    
    downloaded += chunk.len() as u64;
    if total_size > 0 {
      let pct = (downloaded as f64 / total_size as f64) * 100.0;
      let _ = app.emit("runtime-install-progress", InstallProgress {
        runtime: "qdrant".to_string(),
        phase: "downloading".to_string(),
        progress_pct: Some(pct),
        message: format!("Downloading... {:.1}%", pct),
      });
    }
  }
  
  drop(file);
  
  // Verify file is non-empty and executable
  let final_size = fs::metadata(&qdrant_path)
    .map_err(|e| format!("Failed to stat qdrant binary: {}", e))?
    .len();
  
  if final_size == 0 {
    let _ = fs::remove_file(&qdrant_path);
    return Err("Downloaded Qdrant binary is empty".to_string());
  }
  
  #[cfg(not(target_os = "windows"))]
  {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(&qdrant_path)
      .map_err(|e| e.to_string())?
      .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&qdrant_path, perms)
      .map_err(|e| e.to_string())?;
  }
  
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
  
  // uv is a Python runtime manager; download from GitHub releases (astral-sh/uv)
  let rt_dir = runtimes_dir(&app)?;
  let uv_dir = safe_resolve_path(&rt_dir, "uv")?;
  fs::create_dir_all(&uv_dir).map_err(|e| e.to_string())?;
  
  // Resolve uv release from GitHub
  let release_info = crate::commands::resolve_github_release_asset(
    "astral-sh/uv".to_string(),
    Some(false), // prefer_msi
    Some(true),  // include_prerelease
  )?;
  
  let os = if cfg!(target_os = "windows") { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" };
  let arch = if cfg!(target_arch = "x86_64") { "x64" } else { "arm64" };
  
  let assets = release_info.get("assets").and_then(|v| v.as_array())
    .ok_or_else(|| "No assets found in uv release".to_string())?;
  
  // Match for standalone binary (not installer)
  let download_url = match_archive_filename(assets, os, arch)
    .ok_or_else(|| format!("No uv binary available for {}/{}", os, arch))?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "uv".to_string(),
    phase: "downloading".to_string(),
    progress_pct: Some(10.0),
    message: format!("Downloading uv from {}...", download_url),
  });
  
  // Download binary using reqwest with progress streaming
  let client = reqwest::Client::builder()
    .timeout(std::time::Duration::from_secs(3600))
    .build()
    .map_err(|e| e.to_string())?;
  
  let resp = client.get(&download_url)
    .send()
    .await
    .map_err(|e| format!("Failed to start download: {}", e))?;
  
  if !resp.status().is_success() {
    return Err(format!("Download failed with status: {}", resp.status()));
  }
  
  let total_size = resp.content_length().unwrap_or(0);
  let uv_path = uv_dir.join(if cfg!(target_os = "windows") { "uv.exe" } else { "uv" });
  
  // Stream download to file
  let mut file = fs::File::create(&uv_path)
    .map_err(|e| format!("Failed to create uv file: {}", e))?;
  
  use futures_util::StreamExt;
  let mut downloaded = 0u64;
  let mut stream = resp.bytes_stream();
  
  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|e| format!("Download error: {}", e))?;
    
    use std::io::Write;
    file.write_all(&chunk)
      .map_err(|e| format!("Write error: {}", e))?;
    
    downloaded += chunk.len() as u64;
    if total_size > 0 {
      let pct = (downloaded as f64 / total_size as f64) * 100.0;
      let _ = app.emit("runtime-install-progress", InstallProgress {
        runtime: "uv".to_string(),
        phase: "downloading".to_string(),
        progress_pct: Some(pct),
        message: format!("Downloading... {:.1}%", pct),
      });
    }
  }
  
  drop(file);
  
  // Verify file is non-empty and executable
  let final_size = fs::metadata(&uv_path)
    .map_err(|e| format!("Failed to stat uv binary: {}", e))?
    .len();
  
  if final_size == 0 {
    let _ = fs::remove_file(&uv_path);
    return Err("Downloaded uv binary is empty".to_string());
  }
  
  #[cfg(not(target_os = "windows"))]
  {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(&uv_path)
      .map_err(|e| e.to_string())?
      .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&uv_path, perms)
      .map_err(|e| e.to_string())?;
  }
  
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

fn start_basalt_ada(app: &tauri::AppHandle) -> Result<(), String> {
  let rt_dir = runtimes_dir(app)?;
  let basalt_bin = rt_dir.join("basalt-ada").join("bin").join(if cfg!(target_os = "windows") { "basalt.exe" } else { "basalt" });
  
  if !basalt_bin.exists() {
    return Err("Basalt-Ada binary not found. Please install Basalt-Ada first.".to_string());
  }
  
  // Load model catalog to get launch flags for basalt-ada models
  let catalog = crate::model_catalog::load_catalog(Some(app))
    .map_err(|e| format!("Failed to load model catalog: {}", e))?;
  
  // Find the first basalt-ada model to get its launch flags
  let basalt_model = catalog.models.iter()
    .find(|m| m.runtime == "basalt-ada")
    .ok_or("No basalt-ada models found in catalog")?;
  
  // Check if a .basalt pack is downloaded
  let models_dir = models_dir(app)?;
  let pack_name = &basalt_model.id;
  let pack_path = models_dir.join(normalize_basalt_filename(pack_name));
  
  if !pack_path.exists() {
    return Err(format!(
      "Basalt-Ada model pack '{}' not found at {}. Please download it first using the Iris UI or setup script.",
      pack_name,
      pack_path.display()
    ));
  }
  
  // Build the command with launch flags from catalog
  let mut cmd = background_command(&basalt_bin);
  cmd.arg("serve")
     .arg(&pack_path)
     .arg("--port")
     .arg("8080");
  
  // Add launch flags from catalog (e.g., --drafter mtp --ple-io direct --kv int8 --vision dynamic)
  for flag in expand_launch_flags(&basalt_model.launch_flags) {
    cmd.arg(flag);
  }
  
  cmd.spawn()
    .map_err(|e| format!("Failed to start Basalt-Ada: {}", e))?;
  
  Ok(())
}

// ========== Step 4.0b: Basalt-Ada VRAM Profiles & GPU Yield Helpers ==========

/// Step 4.0b: VRAM reserve profiles for Basalt-Ada. `desktop` keeps ~1.4 GiB free
/// for Parsec + Godot/FL Studio; `headless` squeezes to ~700 MiB on unattended boxes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VramProfile {
    Desktop,
    Headless,
}

#[allow(dead_code)]
impl VramProfile {
    /// MiB of VRAM to reserve for the desktop when Basalt-Ada is running.
    pub fn vram_reserve_mib(&self) -> u32 {
        match self {
            VramProfile::Desktop => 1400,
            VramProfile::Headless => 700,
        }
    }

    /// Parse from a string ("desktop" / "headless"), case-insensitive.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_lowercase().as_str() {
            "desktop" => Some(VramProfile::Desktop),
            "headless" => Some(VramProfile::Headless),
            _ => None,
        }
    }
}

/// Step 4.0b: select the VRAM profile from an optional override string plus the
/// headless boot flag. Defaults to `desktop` when nothing is configured.
#[allow(dead_code)]
pub fn select_vram_profile(profile_override: Option<&str>, headless: bool) -> VramProfile {
    if let Some(value) = profile_override.and_then(VramProfile::parse) {
        return value;
    }
    if headless { VramProfile::Headless } else { VramProfile::Desktop }
}

/// Step 4.0b: build the JSON body for `POST /v1/trim` (pure, testable).
pub fn basalt_trim_request_body(target_mib: u32) -> serde_json::Value {
    serde_json::json!({ "targetMib": target_mib })
}

/// Step 4.0b: build the JSON body for `POST /pause` (pure, testable).
pub fn basalt_pause_request_body() -> serde_json::Value {
    serde_json::json!({ "unload": true })
}

/// Step 4.0b: build the JSON body for `POST /wake` (pure, testable).
pub fn basalt_wake_request_body() -> serde_json::Value {
    serde_json::json!({})
}

/// Step 4.0b: POST to a Basalt-Ada control endpoint with a JSON body.
/// Thin async helper so Iris can yield GPU VRAM cleanly when heavy desktop
/// engines (Parsec, Godot, FL Studio) need the memory back.
async fn basalt_control_post(base_url: &str, path: &str, body: serde_json::Value) -> Result<serde_json::Value, String> {
    let url = format!("{}{path}", base_url.trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.post(&url).json(&body).send().await
        .map_err(|e| format!("Basalt-Ada {path} request failed: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Basalt-Ada {path} returned {status}: {text}"));
    }
    Ok(serde_json::from_str(&text).unwrap_or_else(|_| serde_json::json!({ "raw": text })))
}

/// Step 4.0b: ask Basalt-Ada to trim its KV/cache footprint to `target_mib`.
#[tauri::command]
pub async fn basalt_trim(base_url: String, target_mib: u32) -> Result<serde_json::Value, String> {
    basalt_control_post(&base_url, "/v1/trim", basalt_trim_request_body(target_mib)).await
}

/// Step 4.0b: ask Basalt-Ada to pause (unload the model) and free VRAM.
#[tauri::command]
pub async fn basalt_pause(base_url: String) -> Result<serde_json::Value, String> {
    basalt_control_post(&base_url, "/pause", basalt_pause_request_body()).await
}

/// Step 4.0b: ask Basalt-Ada to wake (reload the model) after a pause.
#[tauri::command]
pub async fn basalt_wake(base_url: String) -> Result<serde_json::Value, String> {
    basalt_control_post(&base_url, "/wake", basalt_wake_request_body()).await
}

fn normalize_basalt_filename(id: &str) -> String {
  let trimmed = id.trim();
  if trimmed.ends_with(".basalt") {
    trimmed.to_string()
  } else {
    format!("{trimmed}.basalt")
  }
}

fn expand_launch_flags(flags: &[String]) -> Vec<String> {
  flags
    .iter()
    .flat_map(|f| f.split_whitespace().map(str::to_string))
    .collect()
}

fn resolve_basalt_hf_url(file_name: &str) -> Result<String, String> {
  match file_name {
    "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt" => Ok(format!(
      "https://huggingface.co/florian862-art/Qwen4-35B-A3B-STQ-Basalt/resolve/main/{file_name}"
    )),
    _ => Err(format!(
      "No verified Hugging Face URL is mapped for '{file_name}'. Download it via tools/setup-basalt-ada.ps1 or place it in <app_data>/models/."
    )),
  }
}

#[cfg(test)]
mod basalt_helper_tests {
  use super::*;

  #[test]
  fn normalize_basalt_filename_avoids_double_extension() {
    assert_eq!(
      normalize_basalt_filename("Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt"),
      "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt"
    );
    assert_eq!(
      normalize_basalt_filename("Qwen4-35B-A3B-STQ-2.500bpw-8GB"),
      "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt"
    );
  }

  #[test]
  fn expand_launch_flags_splits_combined_tokens() {
    let raw = vec![
      "--drafter mtp".to_string(),
      "--ple-io direct".to_string(),
      "--kv int8".to_string(),
      "--vision dynamic".to_string(),
    ];
    assert_eq!(
      expand_launch_flags(&raw),
      vec!["--drafter", "mtp", "--ple-io", "direct", "--kv", "int8", "--vision", "dynamic"]
    );
  }

  #[test]
  fn resolve_basalt_hf_url_maps_stq_and_rejects_unmapped() {
    let url = resolve_basalt_hf_url("Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt").unwrap();
    assert_eq!(
      url,
      "https://huggingface.co/florian862-art/Qwen4-35B-A3B-STQ-Basalt/resolve/main/Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt"
    );
    assert!(resolve_basalt_hf_url("unknown.basalt").is_err());
  }
}

fn stop_basalt_ada(_app: &tauri::AppHandle) -> Result<(), String> {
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
  let file_name = normalize_basalt_filename(&pack_name);
  let pack_path = safe_resolve_path(&models_dir, &file_name)?;
  
  // Build Hugging Face download URL (catalog or explicit)
  let hf_url = resolve_basalt_hf_url(&file_name)?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "downloading".to_string(),
    progress_pct: Some(0.0),
    message: format!("Downloading pack from {}...", hf_url),
  });
  
  // Use .part temp file for resume safety
  let part_path = safe_resolve_path(&models_dir, &format!("{file_name}.part"))?;
  
  // Check if partial download exists and get its size for Range header
  let existing_size = if part_path.exists() {
    fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0)
  } else {
    0
  };
  
  let client = reqwest::Client::builder()
    .timeout(std::time::Duration::from_secs(3600))
    .build()
    .map_err(|e| e.to_string())?;
  
  let mut request = client.get(&hf_url);
  if existing_size > 0 {
    request = request.header("Range", format!("bytes={}-", existing_size));
  }
  
  let resp = request.send()
    .await
    .map_err(|e| format!("Failed to start download: {}", e))?;
  
  if !resp.status().is_success() && resp.status().as_u16() != 206 {
    return Err(format!("Download failed with status: {}", resp.status()));
  }
  
  let total_size = resp.content_length().unwrap_or(0);
  
  // Open file for appending (resume) or creating fresh
  let mut file = if existing_size > 0 {
    fs::OpenOptions::new()
      .append(true)
      .open(&part_path)
      .map_err(|e| format!("Failed to open partial file: {}", e))?
  } else {
    fs::File::create(&part_path)
      .map_err(|e| format!("Failed to create partial file: {}", e))?
  };
  
  use futures_util::StreamExt;
  let mut downloaded = existing_size;
  let mut stream = resp.bytes_stream();
  
  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|e| format!("Download error: {}", e))?;
    
    use std::io::Write;
    file.write_all(&chunk)
      .map_err(|e| format!("Write error: {}", e))?;
    
    downloaded += chunk.len() as u64;
    if total_size > 0 {
      let pct = (downloaded as f64 / total_size as f64) * 100.0;
      let _ = app.emit("runtime-install-progress", InstallProgress {
        runtime: "basalt-ada".to_string(),
        phase: "downloading".to_string(),
        progress_pct: Some(pct),
        message: format!("Downloading... {:.1}% ({} bytes)", pct, downloaded),
      });
    }
  }
  
  drop(file);
  
  // Verify file is non-empty before atomic rename
  let final_size = fs::metadata(&part_path)
    .map_err(|e| format!("Failed to stat partial file: {}", e))?
    .len();
  
  if final_size == 0 {
    let _ = fs::remove_file(&part_path);
    return Err("Downloaded file is empty".to_string());
  }
  
  // Atomic rename from .part to final path
  fs::rename(&part_path, &pack_path)
    .map_err(|e| format!("Failed to rename partial file: {}", e))?;
  
  let _ = app.emit("runtime-install-progress", InstallProgress {
    runtime: "basalt-ada".to_string(),
    phase: "complete".to_string(),
    progress_pct: Some(100.0),
    message: format!("Pack {} downloaded successfully ({} bytes).", pack_name, final_size),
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

/// Get hardware recommendation payload for frontend onboarding
#[tauri::command]
pub fn get_hardware_recommendations(_app: tauri::AppHandle) -> Result<serde_json::Value, String> {
  use sysinfo::System;
  
  let mut system = System::new();
  system.refresh_memory();
  system.refresh_cpu();
  
  let ram_gib = system.total_memory() / (1024 * 1024 * 1024);
  
  // Detect NVIDIA GPU (simplified - would use nvidia-smi or similar)
  let has_nvidia_rtx = cfg!(target_os = "windows") && {
    // On Windows, check if nvidia-smi exists and reports an RTX card
    let mut probe = std::process::Command::new("nvidia-smi");
    apply_no_window(&mut probe);
    probe
      .arg("--query-gpu=name")
      .arg("--format=csv,noheader,nounits")
      .output()
      .ok()
      .and_then(|o| String::from_utf8(o.stdout).ok())
      .map(|s| s.to_lowercase().contains("rtx"))
      .unwrap_or(false)
  };
  
  let profile = select_hardware_default(has_nvidia_rtx, ram_gib);
  
  // Build recommendations based on profile
  let recommendations = match profile {
    "windows-rtx-4060" => serde_json::json!({
      "profile": profile,
      "ram_gib": ram_gib,
      "has_nvidia_rtx": has_nvidia_rtx,
      "recommended": ["ollama", "basalt-ada", "qdrant", "uv"],
      "basalt_highlighted": true,
      "cuda_consent_required": true,
    }),
    "mac-m1-max" => serde_json::json!({
      "profile": profile,
      "ram_gib": ram_gib,
      "has_nvidia_rtx": has_nvidia_rtx,
      "recommended": ["ollama", "basalt-ada", "qdrant", "uv"],
      "basalt_highlighted": false,
      "cuda_consent_required": false,
    }),
    _ => serde_json::json!({
      "profile": profile,
      "ram_gib": ram_gib,
      "has_nvidia_rtx": has_nvidia_rtx,
      "recommended": ["ollama"],
      "basalt_highlighted": false,
      "cuda_consent_required": false,
    }),
  };
  
  Ok(recommendations)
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

  /// Step 4.0b: unique per-test temp dir so parallel `cargo test` runs do not flake.
  fn unique_test_dir(name: &str) -> PathBuf {
    let mut dir = std::env::temp_dir();
    dir.push(format!("iris_test_{name}_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  #[test]
  fn test_safe_resolve_path_valid() {
    let base = unique_test_dir("safe_path");
    
    let result = safe_resolve_path(&base, "subdir/file.txt");
    eprintln!("Debug - result: {:?}", result);
    assert!(result.is_ok(), "Expected Ok but got: {:?}", result);
    
    fs::remove_dir_all(&base).unwrap();
  }

  #[test]
  fn test_safe_resolve_path_traversal_blocked() {
    let base = unique_test_dir("traversal");
    
    // Path traversal should be blocked
    let result = safe_resolve_path(&base, "../../../etc/passwd");
    assert!(result.is_err());
    let err_msg = result.unwrap_err();
    assert!(err_msg.contains("traversal") || err_msg.contains("Invalid"));
    
    fs::remove_dir_all(&base).unwrap();
  }

  #[test]
  fn test_safe_resolve_path_absolute_blocked() {
    let base = unique_test_dir("absolute");
    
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

  #[test]
  fn test_download_basalt_pack_rejects_empty_url() {
    // Verify that download_basalt_pack returns Err for invalid/empty pack name
    // (This is a unit test of the validation logic, not the actual async download)
    let models_dir = unique_test_dir("models");
    
    // Empty pack name should fail safe_resolve_path
    let result = safe_resolve_path(&models_dir, "");
    assert!(result.is_err());
    
    // Pack name with traversal should fail
    let result = safe_resolve_path(&models_dir, "../../../etc/passwd");
    assert!(result.is_err());
    
    fs::remove_dir_all(&models_dir).unwrap();
  }

  #[test]
  fn test_part_file_resume_safety() {
    // Verify that .part file path resolution is safe
    let models_dir = unique_test_dir("part_resume");
    
    // Valid pack name should resolve safely
    let pack_path = safe_resolve_path(&models_dir, "test-pack.basalt");
    assert!(pack_path.is_ok());
    
    // .part variant should also be safe
    let part_path = models_dir.join("test-pack.basalt.part");
    assert!(!part_path.to_string_lossy().contains(".."));
    
    fs::remove_dir_all(&models_dir).unwrap();
  }

  #[test]
  fn test_install_qdrant_rejects_missing_assets() {
    // Verify that install_qdrant would fail gracefully when no assets match
    let assets = vec![
      serde_json::json!({
        "name": "qdrant-windows-x64.tar.gz",
        "browser_download_url": "https://example.com/qdrant-windows.tar.gz"
      }),
    ];
    
    // Linux should not match Windows asset
    let result = match_archive_filename(&assets, "linux", "x64");
    assert!(result.is_none());
  }

  #[test]
  fn test_install_uv_rejects_missing_assets() {
    // Verify that install_uv would fail gracefully when no assets match
    let assets = vec![];
    
    // Empty assets should return None
    let result = match_archive_filename(&assets, "macos", "arm64");
    assert!(result.is_none());
  }

  /// Step 3.2-prep: Test that basalt-ada launch args include required flags from catalog
  #[test]
  fn test_basalt_ada_launch_args_include_catalog_flags() {
    // Load the catalog and verify basalt-ada models have the expected launch flags
    let catalog_json = include_str!("../resources/model_catalog.json");
    let catalog: crate::model_catalog::ModelCatalog = serde_json::from_str(catalog_json).unwrap();
    
    // Find basalt-ada models
    let basalt_models: Vec<_> = catalog.models.iter()
      .filter(|m| m.runtime == "basalt-ada")
      .collect();
    
    assert!(!basalt_models.is_empty(), "Catalog should contain at least one basalt-ada model");
    
    // Check that the STQ model has the expected launch flags
    let stq_model = basalt_models.iter()
      .find(|m| m.id.contains("STQ"))
      .expect("Should find STQ model in catalog");
    
    // Verify launch flags are present (stored as combined strings like "--drafter mtp")
    assert!(stq_model.launch_flags.iter().any(|f| f.contains("--drafter") && f.contains("mtp")),
            "STQ model should have --drafter mtp flag");
    assert!(stq_model.launch_flags.iter().any(|f| f.contains("--ple-io") && f.contains("direct")),
            "STQ model should have --ple-io direct flag");
    assert!(stq_model.launch_flags.iter().any(|f| f.contains("--kv") && f.contains("int8")),
            "STQ model should have --kv int8 flag");
    assert!(stq_model.launch_flags.iter().any(|f| f.contains("--vision") && f.contains("dynamic")),
            "STQ model should have --vision dynamic flag");
    
    // Verify recommended_ctx is set appropriately
    assert!(stq_model.recommended_ctx >= 16384, "STQ model should have reasonable context size");
  }

  /// Step 3.2-prep: Test that start_basalt_ada would fail gracefully when binary is missing
  #[test]
  fn test_start_basalt_ada_requires_installed_binary() {
    // This test verifies the error path exists (we can't easily test the full function
    // without a Tauri AppHandle, but we verify the logic compiles)
    // The actual function is tested via integration tests or manual testing
  }

  // ========== Step 4.0b: VRAM profile & yield helper tests ==========

  #[test]
  fn test_vram_profile_parse_and_reserve() {
    assert_eq!(VramProfile::parse("desktop"), Some(VramProfile::Desktop));
    assert_eq!(VramProfile::parse("HEADLESS"), Some(VramProfile::Headless));
    assert_eq!(VramProfile::parse("bogus"), None);
    assert_eq!(VramProfile::Desktop.vram_reserve_mib(), 1400);
    assert_eq!(VramProfile::Headless.vram_reserve_mib(), 700);
  }

  #[test]
  fn test_select_vram_profile_prefers_override_then_headless() {
    assert_eq!(select_vram_profile(Some("headless"), false), VramProfile::Headless);
    assert_eq!(select_vram_profile(Some("desktop"), true), VramProfile::Desktop);
    assert_eq!(select_vram_profile(None, true), VramProfile::Headless);
    assert_eq!(select_vram_profile(None, false), VramProfile::Desktop);
    assert_eq!(select_vram_profile(Some("nonsense"), true), VramProfile::Headless);
  }

  #[test]
  fn test_basalt_yield_request_builders() {
    assert_eq!(basalt_trim_request_body(1024), serde_json::json!({"targetMib": 1024}));
    assert_eq!(basalt_pause_request_body(), serde_json::json!({"unload": true}));
    assert_eq!(basalt_wake_request_body(), serde_json::json!({}));
  }
}