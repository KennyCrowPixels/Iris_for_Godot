// model_catalog.rs — Step 2.2: data-driven model catalog & runtime-aware
// hardware recommendations.
//
// Loads the bundled `resources/model_catalog.json` (with an optional user
// override at `<app_data>/model_catalog.json`), probes hardware (including
// NVIDIA GPU generation: Ada RTX 40xx vs Blackwell RTX 50xx), and ranks
// catalog models for the machine + installed runtimes. Exposed to the UI via
// `get_model_catalog` and `get_runtime_aware_recommendations`, and to the
// conversational agent via the read-only `model_catalog` tool.

use serde::{Deserialize, Serialize};
use tauri::Manager;
use std::path::{Path, PathBuf};

/// Known inference runtimes a catalog entry can require.
pub const KNOWN_RUNTIMES: &[&str] = &["ollama", "basalt-ada", "basalt", "strata"];

/// One structured entry of the model catalog. The JSON file uses snake_case
/// keys (readable/editable by hand); serialization to the frontend is camelCase
/// via `rename_all = "camelCase"`, while deserialization ALSO accepts the
/// snake_case keys from `model_catalog.json` via field-level `alias`s.
/// (Using `rename` here would override `rename_all` and force snake_case on
/// BOTH sides, breaking the frontend IPC contract.)
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    #[serde(alias = "display_name")]
    pub display_name: String,
    /// Runtime that serves this model: ollama | basalt-ada | basalt | strata.
    pub runtime: String,
    /// primary | fallback | embedder.
    pub role: String,
    #[serde(alias = "min_vram_gb")]
    pub min_vram_gb: f64,
    #[serde(alias = "min_ram_gb")]
    pub min_ram_gb: f64,
    /// apple_silicon | nvidia_ada | nvidia_blackwell | discrete_any | any.
    #[serde(alias = "gpu_arch")]
    pub gpu_arch: String,
    #[serde(alias = "file_size_gb")]
    pub file_size_gb: f64,
    #[serde(alias = "recommended_ctx")]
    pub recommended_ctx: u64,
    pub vision: bool,
    pub tools: bool,
    #[serde(default, alias = "launch_flags")]
    pub launch_flags: Vec<String>,
    #[serde(default)]
    pub notes: String,
}

/// The parsed catalog file.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalog {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub notes: String,
    pub models: Vec<CatalogModel>,
}

fn default_version() -> u32 {
    1
}

/// Hardware summary used for recommendations. Kept separate from
/// `commands::HardwareProfile` so the ranking logic is pure and unit-testable.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SystemHardware {
    pub os: String,
    /// "apple_silicon" | "nvidia_ada" | "nvidia_blackwell" | "nvidia_other" | "integrated" | "unknown".
    pub gpu_arch: String,
    pub gpu_name: String,
    pub vram_gb: f64,
    pub ram_gb: f64,
}

/// One ranked recommendation with a plain-English `why` note.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelRecommendation {
    pub model: CatalogModel,
    /// 0 = best. Ties broken by catalog order.
    pub rank: usize,
    /// True when the required runtime is installed on this machine.
    pub runtime_installed: bool,
    /// Plain-English explanation of why this model is (or is not) recommended.
    pub why: String,
}

/// Result of `get_runtime_aware_recommendations`.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationReport {
    pub hardware: SystemHardware,
    pub installed_runtimes: Vec<String>,
    pub recommendations: Vec<ModelRecommendation>,
    /// Catalog entries that fit the hardware but whose runtime is NOT installed,
    /// each with a tip about what installing that runtime would unlock.
    pub unlock_tips: Vec<String>,
}

// ---------------------------------------------------------------------------
// Catalog loading
// ---------------------------------------------------------------------------

/// The catalog JSON compiled into the binary. This is the single source of
/// truth for the bundled catalog; `resources/model_catalog.json` is the
/// human-editable copy shipped alongside it (and bundled as a Tauri resource).
const EMBEDDED_CATALOG_JSON: &str = include_str!("../resources/model_catalog.json");

/// Parse catalog JSON text. Returns an error naming the first invalid entry.
pub fn parse_catalog(json: &str) -> Result<ModelCatalog, String> {
    let catalog: ModelCatalog =
        serde_json::from_str(json).map_err(|err| format!("model_catalog.json is invalid: {err}"))?;
    if catalog.models.is_empty() {
        return Err("model_catalog.json contains no models".into());
    }
    for model in &catalog.models {
        if !KNOWN_RUNTIMES.contains(&model.runtime.as_str()) {
            return Err(format!(
                "model '{}' requires unknown runtime '{}' (expected one of: {})",
                model.id,
                model.runtime,
                KNOWN_RUNTIMES.join(", ")
            ));
        }
    }
    Ok(catalog)
}

/// Load the catalog: user override at `<app_data>/model_catalog.json` wins,
/// otherwise the bundled (embedded + resource-dir) catalog is used.
pub fn load_catalog(app: Option<&tauri::AppHandle>) -> Result<ModelCatalog, String> {
    if let Some(app) = app {
        if let Ok(dir) = app.path().app_data_dir() {
            let override_path = dir.join("model_catalog.json");
            if override_path.is_file() {
                let text = std::fs::read_to_string(&override_path)
                    .map_err(|err| format!("failed to read {}: {err}", override_path.display()))?;
                return parse_catalog(&text);
            }
        }
        // Prefer the bundled resource copy when present so shipped edits apply
        // without recompiling; fall back to the embedded copy in dev.
        if let Ok(resource_dir) = app.path().resource_dir() {
            for candidate in resource_dir_candidates(&resource_dir) {
                if candidate.is_file() {
                    if let Ok(text) = std::fs::read_to_string(&candidate) {
                        if let Ok(catalog) = parse_catalog(&text) {
                            return Ok(catalog);
                        }
                    }
                }
            }
        }
    }
    parse_catalog(EMBEDDED_CATALOG_JSON)
}

fn resource_dir_candidates(resource_dir: &Path) -> Vec<PathBuf> {
    vec![
        resource_dir.join("model_catalog.json"),
        resource_dir.join("resources").join("model_catalog.json"),
    ]
}

// ---------------------------------------------------------------------------
// Hardware probing (NVIDIA generation aware)
// ---------------------------------------------------------------------------

/// Classify an NVIDIA GPU name into an architecture key.
/// Pure and unit-testable: no process spawning.
///   RTX 40xx / RTX 4080 / L40 / A6000  -> "nvidia_ada"
///   RTX 50xx / RTX PRO 6000 Blackwell  -> "nvidia_blackwell"
///   anything else NVIDIA               -> "nvidia_other"
pub fn classify_nvidia_gpu(gpu_name: &str) -> &'static str {
    let upper = gpu_name.to_uppercase();
    // Blackwell: RTX 50-series consumer cards and RTX PRO workstation cards.
    if upper.contains("RTX 50") || upper.contains("RTX PRO") || upper.contains("GB20") || upper.contains("GB10") {
        return "nvidia_blackwell";
    }
    // Ada Lovelace: RTX 40-series consumer cards plus Ada workstation cards.
    if upper.contains("RTX 40") || upper.contains("L40") || upper.contains("L4 ") || upper.contains("RTX A") || upper.contains("L40S") {
        return "nvidia_ada";
    }
    "nvidia_other"
}

/// Probe the machine: OS, RAM, and (when detectable) GPU name/VRAM/arch.
/// Apple Silicon is detected by OS+arch; NVIDIA via nvidia-smi. Fail-soft:
/// any probe failure degrades to "unknown" rather than erroring.
pub fn probe_system_hardware() -> SystemHardware {
    let os = format!(
        "{} {} {}",
        std::env::consts::OS,
        std::env::consts::ARCH,
        os_pretty_version()
    );

    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        let ram_gb = total_ram_gb();
        return SystemHardware {
            os,
            gpu_arch: "apple_silicon".into(),
            gpu_name: "Apple Silicon (Metal, unified memory)".into(),
            vram_gb: 0.0,
            ram_gb,
        };
    }

    #[allow(unreachable_code)]
    {
        let (gpu_name, vram_gb) = probe_nvidia();
        let gpu_arch = if gpu_name.is_empty() {
            "unknown".to_string()
        } else {
            classify_nvidia_gpu(&gpu_name).to_string()
        };
        SystemHardware {
            os,
            gpu_arch,
            gpu_name: if gpu_name.is_empty() { "None detected".into() } else { gpu_name },
            vram_gb,
            ram_gb: total_ram_gb(),
        }
    }
}

fn os_pretty_version() -> String {
    #[cfg(target_os = "macos")]
    {
        return std::process::Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .unwrap_or_default();
    }
    #[cfg(not(target_os = "macos"))]
    {
        return String::new();
    }
}

fn total_ram_gb() -> f64 {
    // sysinfo is already a dependency; reuse it for a single total-memory read.
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.total_memory() as f64 / (1024.0 * 1024.0 * 1024.0)
}

fn probe_nvidia() -> (String, f64) {
    let out = std::process::Command::new("nvidia-smi")
        .args(["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])
        .output();
    match out {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let line = text.lines().next().unwrap_or("").trim();
            let parts: Vec<&str> = line.splitn(2, ',').collect();
            let name = parts.first().map(|s| s.trim().to_string()).unwrap_or_default();
            let vram = parts
                .get(1)
                .and_then(|s| s.trim().parse::<f64>().ok())
                .map(|mib| mib / 1024.0)
                .unwrap_or(0.0);
            (name, vram)
        }
        _ => (String::new(), 0.0),
    }
}

/// Detect which of the known runtimes are installed on this machine.
/// Ollama: `ollama --version`. Basalt family: executable on PATH.
pub fn probe_installed_runtimes() -> Vec<String> {
    probe_installed_runtimes_in(None)
}

/// Probe for installed runtimes, checking both PATH and managed app_data directories.
/// When `app_data_dir` is provided, also checks `<app_data_dir>/runtimes/<name>/bin/<binary>`.
pub fn probe_installed_runtimes_in(app_data_dir: Option<&std::path::Path>) -> Vec<String> {
    let mut installed = Vec::new();
    if runtime_binary_present("ollama") {
        installed.push("ollama".into());
    }
    for name in ["basalt-ada", "basalt", "strata"] {
        if runtime_binary_present(name) {
            installed.push(name.to_string());
            continue;
        }
        // Check managed runtime directories
        if let Some(dir) = app_data_dir {
            let stem = match name {
                "basalt-ada" | "basalt" => "basalt",
                other => other,
            };
            let binary_name = if cfg!(target_os = "windows") {
                format!("{stem}.exe")
            } else {
                stem.to_string()
            };
            let runtime_path = dir.join("runtimes").join(name).join("bin").join(&binary_name);
            if runtime_path.exists() {
                installed.push(name.to_string());
            }
        }
    }
    installed
}

fn runtime_binary_present(name: &str) -> bool {
    #[cfg(target_os = "windows")]
    let mut probe = std::process::Command::new("where");
    #[cfg(not(target_os = "windows"))]
    let mut probe = std::process::Command::new("which");
    #[cfg(not(target_os = "windows"))]
    {
        probe.arg(name);
    }
    #[cfg(target_os = "windows")]
    {
        probe.arg(name);
    }
    probe
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Recommendation ranking (pure — unit tested)
// ---------------------------------------------------------------------------

/// Does a catalog entry's `gpu_arch` requirement match the machine?
fn arch_matches(required: &str, hardware: &SystemHardware) -> bool {
    match required {
        "any" => true,
        "apple_silicon" => hardware.gpu_arch == "apple_silicon",
        "nvidia_ada" => hardware.gpu_arch == "nvidia_ada",
        "nvidia_blackwell" => hardware.gpu_arch == "nvidia_blackwell",
        "discrete_any" => matches!(
            hardware.gpu_arch.as_str(),
            "nvidia_ada" | "nvidia_blackwell" | "nvidia_other"
        ),
        _ => false,
    }
}

/// Score one catalog entry against the machine. Returns None when the entry
/// cannot run here at all (arch mismatch or insufficient VRAM/RAM).
///
/// Ranking rule: entries whose runtime is INSTALLED rank ahead of entries
/// whose runtime is missing (the latter only surface as unlock tips), then
/// primary roles before fallbacks before embedders, then smaller file size
/// (faster to fetch/run) wins ties.
fn score_entry(
    model: &CatalogModel,
    hardware: &SystemHardware,
    installed: &[String],
) -> Option<f64> {
    if !arch_matches(&model.gpu_arch, hardware) {
        return None;
    }
    // Apple Silicon uses unified memory: VRAM requirement is satisfied by RAM.
    let memory_gb = if hardware.gpu_arch == "apple_silicon" {
        hardware.ram_gb
    } else {
        hardware.vram_gb // discrete: VRAM is the binding constraint
    };
    if model.min_vram_gb > 0.0 && memory_gb + 1e-9 < model.min_vram_gb {
        return None;
    }
    if model.min_ram_gb > 0.0 && hardware.ram_gb + 1e-9 < model.min_ram_gb {
        return None;
    }
    let runtime_installed = installed.iter().any(|rt| rt == &model.runtime);
    let runtime_score = if runtime_installed { 0.0 } else { 10.0 };
    let role_score = match model.role.as_str() {
        "primary" => 0.0,
        "embedder" => 2.0,
        _ => 1.0,
    };
    // Capability bonus: among equal runtime/role tiers, models with vision or
    // tool calling are more useful than bare text models of similar size.
    let capability_score = if model.vision || model.tools { 0.0 } else { 0.5 };
    Some(runtime_score + role_score + capability_score + model.file_size_gb / 100.0)
}

/// Plain-English explanation for one ranked recommendation.
fn explain(model: &CatalogModel, hardware: &SystemHardware, installed: &[String]) -> String {
    let mut parts = Vec::new();
    match hardware.gpu_arch.as_str() {
        "apple_silicon" => parts.push(format!(
            "This is an Apple Silicon Mac with {:.0} GB unified memory; {} runs comfortably through Ollama's Metal backend.",
            hardware.ram_gb, model.id
        )),
        "nvidia_ada" => parts.push(format!(
            "An NVIDIA RTX 40-series (Ada) card with {:.1} GB VRAM was detected; {} is sized for it.",
            hardware.vram_gb, model.id
        )),
        "nvidia_blackwell" => parts.push(format!(
            "An NVIDIA RTX 50-series (Blackwell) card with {:.1} GB VRAM was detected; {} uses the Blackwell-optimized kernels.",
            hardware.vram_gb, model.id
        )),
        _ => parts.push(format!(
            "GPU '{}' with {:.1} GB VRAM and {:.0} GB RAM; {} fits this machine.",
            hardware.gpu_name, hardware.vram_gb, hardware.ram_gb, model.id
        )),
    }
    if installed.iter().any(|rt| *rt == model.runtime) {
        parts.push(format!("The {} runtime is installed, so this model can be served today.", model.runtime));
    } else {
        parts.push(format!(
            "Note: the {} runtime is NOT installed yet — installing {} unlocks this model.",
            model.runtime, model.runtime
        ));
    }
    if !model.launch_flags.is_empty() {
        parts.push(format!("Launch with: {}", model.launch_flags.join(" ")));
    }
    if !model.notes.is_empty() {
        parts.push(model.notes.clone());
    }
    parts.join(" ")
}

/// Rank catalog models for `hardware` given the `installed_runtimes` list.
/// Pure function: no process spawning, no Tauri handles — fully unit-testable.
pub fn recommend_models_for_system(
    catalog: &ModelCatalog,
    hardware: &SystemHardware,
    installed_runtimes: &[String],
) -> RecommendationReport {
    let mut scored: Vec<(f64, usize, &CatalogModel)> = Vec::new();
    for (index, model) in catalog.models.iter().enumerate() {
        if let Some(score) = score_entry(model, hardware, installed_runtimes) {
            scored.push((score, index, model));
        }
    }
    // Lower score is better; catalog order breaks ties.
    scored.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal).then(a.1.cmp(&b.1)));

    let recommendations: Vec<ModelRecommendation> = scored
        .iter()
        .enumerate()
        .map(|(rank, (_, _, model))| ModelRecommendation {
            model: (*model).clone(),
            rank,
            runtime_installed: installed_runtimes.iter().any(|rt| rt == &model.runtime),
            why: explain(model, hardware, installed_runtimes),
        })
        .collect();

    // Unlock tips: entries that fit the hardware but whose runtime is missing.
    let mut unlock_tips = Vec::new();
    for model in &catalog.models {
        if score_entry(model, hardware, installed_runtimes).is_none() {
            continue;
        }
        if installed_runtimes.iter().any(|rt| rt == &model.runtime) {
            continue;
        }
        unlock_tips.push(format!(
            "Installing {} would unlock {} ({}), which fits this machine's hardware.",
            model.runtime, model.display_name, model.id
        ));
    }

    RecommendationReport {
        hardware: hardware.clone(),
        installed_runtimes: installed_runtimes.to_vec(),
        recommendations,
        unlock_tips,
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Return the full model catalog (bundled or user-overridden).
#[tauri::command]
pub fn get_model_catalog(app: tauri::AppHandle) -> Result<ModelCatalog, String> {
    load_catalog(Some(&app))
}

/// Rank catalog models for this machine + installed runtimes.
#[tauri::command]
pub async fn get_runtime_aware_recommendations(
    app: tauri::AppHandle,
) -> Result<RecommendationReport, String> {
    tokio::task::spawn_blocking(move || {
        let catalog = load_catalog(Some(&app))?;
        let hardware = probe_system_hardware();
        let app_data_dir = app.path().app_data_dir().ok();
        let installed = probe_installed_runtimes_in(app_data_dir.as_deref());
        Ok(recommend_models_for_system(&catalog, &hardware, &installed))
    })
    .await
    .map_err(|e| format!("Recommendation task failed: {e}"))?
}

// ---------------------------------------------------------------------------
// Agent-facing lookup (read-only)
// ---------------------------------------------------------------------------

/// Compact, agent-friendly summary of the catalog for advising on model
/// choices. Read-only; never mutates state.
pub fn catalog_summary_for_agent() -> Result<serde_json::Value, String> {
    let catalog = parse_catalog(EMBEDDED_CATALOG_JSON)?;
    let models: Vec<serde_json::Value> = catalog
        .models
        .iter()
        .map(|model| {
            serde_json::json!({
                "id": model.id,
                "displayName": model.display_name,
                "runtime": model.runtime,
                "role": model.role,
                "minVramGb": model.min_vram_gb,
                "minRamGb": model.min_ram_gb,
                "gpuArch": model.gpu_arch,
                "fileSizeGb": model.file_size_gb,
                "recommendedCtx": model.recommended_ctx,
                "vision": model.vision,
                "tools": model.tools,
                "launchFlags": model.launch_flags,
                "notes": model.notes,
            })
        })
        .collect();
    Ok(serde_json::json!({
        "version": catalog.version,
        "notes": catalog.notes,
        "models": models,
        "howToUse": "Recommend models by matching the user's hardware (OS, GPU arch, VRAM, RAM) and installed runtimes (ollama, basalt-ada, basalt, strata) to each entry's gpuArch/minVramGb/minRamGb/runtime fields. Prefer role=primary when the runtime is installed; suggest role=fallback otherwise.",
    }))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn test_catalog() -> ModelCatalog {
        parse_catalog(EMBEDDED_CATALOG_JSON).expect("embedded catalog must parse")
    }

    fn hw(gpu_arch: &str, vram: f64, ram: f64) -> SystemHardware {
        SystemHardware {
            os: "test".into(),
            gpu_arch: gpu_arch.into(),
            gpu_name: "test-gpu".into(),
            vram_gb: vram,
            ram_gb: ram,
        }
    }

    fn ids(report: &RecommendationReport) -> Vec<String> {
        report.recommendations.iter().map(|r| r.model.id.clone()).collect()
    }

    #[test]
    fn embedded_catalog_parses_and_covers_required_entries() {
        let catalog = test_catalog();
        assert!(catalog.models.len() >= 9);
        for expected in [
            "qwen4-planner-256k:latest",
            "qwen4:35b-a3b",
            "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt",
            "Qwen4-35B-A3B-NVFP4.basalt",
            "qwen3.5:4b",
            "qwen2.5:3b",
            "bge-m3:latest",
        ] {
            assert!(
                catalog.models.iter().any(|m| m.id == expected),
                "catalog is missing {expected}"
            );
        }
        // basalt + strata entries exist too.
        assert!(catalog.models.iter().any(|m| m.runtime == "basalt"));
        assert!(catalog.models.iter().any(|m| m.runtime == "strata"));
    }

    #[test]
    fn nvidia_generation_classification() {
        assert_eq!(classify_nvidia_gpu("NVIDIA GeForce RTX 4060"), "nvidia_ada");
        assert_eq!(classify_nvidia_gpu("NVIDIA GeForce RTX 4090 Laptop GPU"), "nvidia_ada");
        assert_eq!(classify_nvidia_gpu("NVIDIA RTX 5080"), "nvidia_blackwell");
        assert_eq!(classify_nvidia_gpu("NVIDIA GeForce RTX 5070 Ti"), "nvidia_blackwell");
        assert_eq!(classify_nvidia_gpu("NVIDIA RTX PRO 6000 Blackwell"), "nvidia_blackwell");
        assert_eq!(classify_nvidia_gpu("NVIDIA GeForce RTX 3080"), "nvidia_other");
        assert_eq!(classify_nvidia_gpu("NVIDIA A6000"), "nvidia_other");
    }

    #[test]
    fn rtx4060_8gb_with_basalt_ada_recommends_stq_35b() {
        let catalog = test_catalog();
        let hardware = hw("nvidia_ada", 8.0, 32.0);
        let installed = vec!["ollama".to_string(), "basalt-ada".to_string()];
        let report = recommend_models_for_system(&catalog, &hardware, &installed);
        let top = report.recommendations.first().expect("must recommend something");
        assert_eq!(
            top.model.id, "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt",
            "8GB RTX 4060 + basalt-ada must rank the STQ 35B first, got: {:?}",
            ids(&report)
        );
        assert!(top.runtime_installed);
        assert!(top.why.contains("basalt-ada"));
    }

    #[test]
    fn rtx4060_8gb_ollama_only_recommends_qwen35_4b_with_basalt_tip() {
        let catalog = test_catalog();
        let hardware = hw("nvidia_ada", 8.0, 32.0);
        let installed = vec!["ollama".to_string()];
        let report = recommend_models_for_system(&catalog, &hardware, &installed);
        let top = report.recommendations.first().expect("must recommend something");
        assert_eq!(
            top.model.id, "qwen3.5:4b",
            "8GB RTX 4060 + ollama-only must rank qwen3.5:4b first, got: {:?}",
            ids(&report)
        );
        assert!(top.runtime_installed);
        assert!(
            report.unlock_tips.iter().any(|tip| tip.contains("basalt-ada") && tip.contains("Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt")),
            "must tip that basalt-ada unlocks the STQ 35B, got: {:?}",
            report.unlock_tips
        );
    }

    #[test]
    fn m1_max_64gb_recommends_planner_256k() {
        let catalog = test_catalog();
        let hardware = hw("apple_silicon", 0.0, 64.0);
        let installed = vec!["ollama".to_string()];
        let report = recommend_models_for_system(&catalog, &hardware, &installed);
        let top = report.recommendations.first().expect("must recommend something");
        assert_eq!(
            top.model.id, "qwen4-planner-256k:latest",
            "M1 Max 64GB must rank the 256K planner first, got: {:?}",
            ids(&report)
        );
        assert!(top.runtime_installed);
    }

    #[test]
    fn rtx5080_with_basalt_recommends_blackwell_entry() {
        let catalog = test_catalog();
        let hardware = hw("nvidia_blackwell", 16.0, 32.0);
        let installed = vec!["ollama".to_string(), "basalt".to_string()];
        let report = recommend_models_for_system(&catalog, &hardware, &installed);
        let top = report.recommendations.first().expect("must recommend something");
        assert_eq!(
            top.model.id, "Qwen4-35B-A3B-NVFP4-50xx.basalt",
            "RTX 5080 + basalt must rank the Blackwell entry first, got: {:?}",
            ids(&report)
        );
    }

    #[test]
    fn embedder_is_always_recommended_when_ram_allows() {
        let catalog = test_catalog();
        let hardware = hw("nvidia_ada", 8.0, 32.0);
        let installed = vec!["ollama".to_string()];
        let report = recommend_models_for_system(&catalog, &hardware, &installed);
        assert!(
            report.recommendations.iter().any(|r| r.model.id == "bge-m3:latest"),
            "universal embedder must appear in recommendations"
        );
    }

    #[test]
    fn invalid_catalog_is_rejected() {
        assert!(parse_catalog("{}").is_err());
        assert!(parse_catalog("{\"models\":[]}").is_err());
        assert!(parse_catalog(
            "{\"models\":[{\"id\":\"x\",\"display_name\":\"x\",\"runtime\":\"unknown-rt\",\"role\":\"primary\",\"min_vram_gb\":0,\"min_ram_gb\":0,\"gpu_arch\":\"any\",\"file_size_gb\":1,\"recommended_ctx\":1,\"vision\":false,\"tools\":false}]}"
        )
        .is_err());
    }

    #[test]
    fn agent_summary_contains_all_models() {
        let summary = catalog_summary_for_agent().expect("agent summary must build");
        let models = summary["models"].as_array().expect("models array");
        assert!(models.len() >= 9);
        assert!(summary["howToUse"].as_str().is_some());
    }

    /// Regression guard for the Settings -> LLM blank-screen crash: the
    /// frontend (`ModelRecommendationsPanel.tsx`) expects camelCase keys over
    /// IPC, while `resources/model_catalog.json` is hand-edited in snake_case.
    /// Field-level `rename` attributes used to override `rename_all` and force
    /// snake_case on BOTH sides; `alias` keeps serialization camelCase while
    /// still accepting snake_case input.
    #[test]
    fn report_serializes_camelcase_and_catalog_deserializes_snake_case() {
        // 1) Deserialization: the bundled snake_case catalog must still parse.
        let catalog = test_catalog();
        assert!(!catalog.models.is_empty());

        // 2) Serialization: RecommendationReport -> JSON must be camelCase.
        let hardware = SystemHardware {
            os: "test".into(),
            gpu_arch: "apple_silicon".into(),
            gpu_name: "test-gpu".into(),
            vram_gb: 0.0,
            ram_gb: 64.0,
        };
        let report = recommend_models_for_system(&catalog, &hardware, &["ollama".to_string()]);
        let value = serde_json::to_value(&report).expect("report must serialize");

        // Top-level keys are camelCase.
        assert!(value.get("installedRuntimes").is_some(), "expected installedRuntimes key");
        assert!(value.get("unlockTips").is_some(), "expected unlockTips key");
        assert!(value.get("installed_runtimes").is_none(), "snake_case keys must not leak");
        assert!(value.get("unlock_tips").is_none(), "snake_case keys must not leak");

        // recommendations[0].model carries every camelCase field the frontend reads.
        let model = &value["recommendations"][0]["model"];
        for key in [
            "displayName",
            "minVramGb",
            "minRamGb",
            "gpuArch",
            "fileSizeGb",
            "recommendedCtx",
            "launchFlags",
        ] {
            assert!(model.get(key).is_some(), "expected camelCase key `{key}` in recommendations[0].model");
        }
        for key in [
            "display_name",
            "min_vram_gb",
            "min_ram_gb",
            "gpu_arch",
            "file_size_gb",
            "recommended_ctx",
            "launch_flags",
        ] {
            assert!(model.get(key).is_none(), "snake_case key `{key}` must not leak to the frontend");
        }

        // 3) A hand-written snake_case entry (like model_catalog.json) parses,
        //    including the defaulted launch_flags field.
        let snake = r#"{
            "id": "test-model",
            "display_name": "Test Model",
            "runtime": "ollama",
            "role": "primary",
            "min_vram_gb": 0,
            "min_ram_gb": 8,
            "gpu_arch": "any",
            "file_size_gb": 4,
            "recommended_ctx": 8192,
            "vision": false,
            "tools": true,
            "launch_flags": ["--flag"]
        }"#;
        let parsed: CatalogModel = serde_json::from_str(snake).expect("snake_case entry must parse");
        assert_eq!(parsed.display_name, "Test Model");
        assert_eq!(parsed.launch_flags, vec!["--flag".to_string()]);
    }

    #[test]
    fn probe_installed_runtimes_in_detects_managed_basalt_ada() {
        use std::fs;
        use tempfile::TempDir;

        // Create a temporary directory structure mimicking app_data_dir
        let temp_dir = TempDir::new().expect("failed to create temp dir");
        let app_data = temp_dir.path();
        
        // Create basalt-ada runtime directory with the correct binary name
        let basalt_ada_bin = app_data.join("runtimes").join("basalt-ada").join("bin");
        fs::create_dir_all(&basalt_ada_bin).expect("failed to create basalt-ada bin dir");

        // Create the basalt-ada binary (with .exe on Windows)
        let binary_name = if cfg!(target_os = "windows") {
            "basalt.exe"
        } else {
            "basalt"
        };
        let binary_path = basalt_ada_bin.join(binary_name);
        fs::write(&binary_path, b"#!/bin/sh\necho test").expect("failed to write test binary");

        // Probe with the temp app_data_dir
        let installed = probe_installed_runtimes_in(Some(app_data));

        // Should detect basalt-ada from the managed directory
        assert!(
            installed.contains(&"basalt-ada".to_string()),
            "probe_installed_runtimes_in must detect managed basalt-ada at runtimes/basalt-ada/bin/, got: {:?}",
            installed
        );

        // Clean up is automatic via TempDir drop
    }
}