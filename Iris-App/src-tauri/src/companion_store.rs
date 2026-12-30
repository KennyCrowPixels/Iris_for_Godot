// Wired into Companion macro tab in Phase C
#![allow(dead_code)]

//! PC-10: Disk-backed companion profile & avatar store.
//!
//! `<app_data_dir>/companion_profile.json` stores only lightweight metadata
//! (`companion_name`, `persona_prompt`, `completion_sound_enabled`, and a
//! `<state>` -> filename map). Avatar image bytes live as separate files under
//! `<app_data_dir>/companion_avatars/<state>.<ext>`; data URLs are only ever
//! materialized in the returned API DTO, never persisted to the JSON.

use tauri::Manager;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

/// Strict state allowlist. Anything outside this list is rejected outright,
/// which also prevents path traversal via state names.
const ALLOWED_STATES: &[&str] = &[
    "idle",
    "thinking",
    "reading",
    "editing",
    "running_tool",
    "recovering",
    "paused",
    "error",
];

/// 4 MiB decoded cap for a single avatar payload.
const MAX_AVATAR_BYTES: usize = 4 * 1024 * 1024;

const PROFILE_FILE: &str = "companion_profile.json";
const AVATAR_DIR: &str = "companion_avatars";
const MAX_NAME_LEN: usize = 40;

/// API DTO returned to the frontend. `avatars` maps `<state>` ->
/// `data:image/...;base64,...` data URLs loaded from disk files.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionProfile {
    pub companion_name: String,
    pub persona_prompt: String,
    pub completion_sound_enabled: bool,
    pub avatars: BTreeMap<String, String>,
}

impl Default for CompanionProfile {
    fn default() -> Self {
        Self {
            companion_name: "Iris".to_string(),
            persona_prompt: String::new(),
            completion_sound_enabled: true,
            avatars: BTreeMap::new(),
        }
    }
}

/// On-disk metadata: `<state>` -> filename only (never raw base64).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ProfileMeta {
    companion_name: String,
    persona_prompt: String,
    completion_sound_enabled: bool,
    avatars: BTreeMap<String, String>,
}

impl Default for ProfileMeta {
    fn default() -> Self {
        Self {
            companion_name: "Iris".to_string(),
            persona_prompt: String::new(),
            completion_sound_enabled: true,
            avatars: BTreeMap::new(),
        }
    }
}

/// Validate a state name against the strict allowlist. Returns the canonical
/// `&'static str` on success; rejects anything else (including path traversal
/// attempts like `"../escape"`).
pub fn validate_avatar_state(state: &str) -> Result<&'static str, String> {
    ALLOWED_STATES
        .iter()
        .find(|s| **s == state)
        .copied()
        .ok_or_else(|| format!("invalid companion avatar state '{state}'"))
}

/// Parse a `data:image/...;base64,<payload>` URL. Returns
/// `(ext, mime, decoded_bytes)`. Accepts only png/jpeg/jpg/gif/webp and
/// rejects empty payloads or decoded sizes above `MAX_AVATAR_BYTES`.
pub fn parse_image_data_url(data_url: &str) -> Result<(&'static str, &'static str, Vec<u8>), String> {
    let Some(rest) = data_url.strip_prefix("data:") else {
        return Err("not a data URL (missing 'data:' prefix)".to_string());
    };
    let Some((header, payload)) = rest.split_once(';') else {
        return Err("malformed data URL (missing ';base64,' section)".to_string());
    };
    let mime = header.trim();
    let (ext, canonical_mime) = match mime.to_ascii_lowercase().as_str() {
        "image/png" => ("png", "image/png"),
        "image/jpeg" | "image/jpg" => ("jpg", "image/jpeg"),
        "image/gif" => ("gif", "image/gif"),
        "image/webp" => ("webp", "image/webp"),
        other => return Err(format!("unsupported image MIME '{other}'")),
    };
    let payload = payload
        .strip_prefix("base64,")
        .ok_or_else(|| "malformed data URL (expected ';base64,' marker)".to_string())?;
    let bytes = B64
        .decode(payload)
        .map_err(|e| format!("base64 decode failed: {e}"))?;
    if bytes.is_empty() {
        return Err("avatar payload is empty".to_string());
    }
    if bytes.len() > MAX_AVATAR_BYTES {
        return Err(format!(
            "avatar payload exceeds {MAX_AVATAR_BYTES} byte cap ({} bytes)",
            bytes.len()
        ));
    }
    Ok((ext, canonical_mime, bytes))
}

fn profile_path(base_dir: &Path) -> std::path::PathBuf {
    base_dir.join(PROFILE_FILE)
}

fn avatar_dir(base_dir: &Path) -> std::path::PathBuf {
    base_dir.join(AVATAR_DIR)
}

fn load_meta(base_dir: &Path) -> ProfileMeta {
    match fs::read_to_string(profile_path(base_dir)) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => ProfileMeta::default(),
    }
}

fn save_meta(base_dir: &Path, meta: &ProfileMeta) -> Result<(), String> {
    fs::create_dir_all(base_dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    let text =
        serde_json::to_string_pretty(meta).map_err(|e| format!("serialize failed: {e}"))?;
    fs::write(profile_path(base_dir), text).map_err(|e| format!("write failed: {e}"))
}

fn ext_to_mime(ext: &str) -> &'static str {
    match ext {
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/png",
    }
}

/// Materialize the full API DTO: metadata plus data URLs read from disk files.
fn profile_from_meta(base_dir: &Path, meta: &ProfileMeta) -> CompanionProfile {
    let dir = avatar_dir(base_dir);
    let avatars = meta
        .avatars
        .iter()
        .filter_map(|(state, filename)| {
            let bytes = fs::read(dir.join(filename)).ok()?;
            let ext = Path::new(filename)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("png");
            let data_url = format!("data:{};base64,{}", ext_to_mime(ext), B64.encode(&bytes));
            Some((state.clone(), data_url))
        })
        .collect::<BTreeMap<String, String>>();
    CompanionProfile {
        companion_name: if meta.companion_name.trim().is_empty() {
            "Iris".to_string()
        } else {
            meta.companion_name.clone()
        },
        persona_prompt: meta.persona_prompt.clone(),
        completion_sound_enabled: meta.completion_sound_enabled,
        avatars,
    }
}

/// Sanitize a companion name: trim, collapse to at most 40 chars, blank => "Iris".
fn sanitize_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return "Iris".to_string();
    }
    trimmed.chars().take(MAX_NAME_LEN).collect()
}

/// Load the companion profile from `base_dir`. Missing file => defaults.
pub fn load_companion_profile_from(base_dir: &Path) -> Result<CompanionProfile, String> {
    let meta = load_meta(base_dir);
    Ok(profile_from_meta(base_dir, &meta))
}

/// Save lightweight metadata (preserving existing avatar filenames on disk)
/// and return the full profile with data URLs.
pub fn save_companion_profile_to(
    base_dir: &Path,
    companion_name: &str,
    persona_prompt: &str,
    completion_sound_enabled: bool,
) -> Result<CompanionProfile, String> {
    let mut meta = load_meta(base_dir);
    meta.companion_name = sanitize_name(companion_name);
    meta.persona_prompt = persona_prompt.to_string();
    meta.completion_sound_enabled = completion_sound_enabled;
    save_meta(base_dir, &meta)?;
    Ok(profile_from_meta(base_dir, &meta))
}

/// Write an avatar data URL to `companion_avatars/<state>.<ext>`, removing any
/// old file for that state with a different extension, update the JSON
/// metadata, and return the full profile with data URLs.
pub fn save_companion_avatar_to(
    base_dir: &Path,
    state: &str,
    data_url: &str,
) -> Result<CompanionProfile, String> {
    let state = validate_avatar_state(state)?;
    let (ext, _mime, bytes) = parse_image_data_url(data_url)?;

    let dir = avatar_dir(base_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create avatar dir: {e}"))?;

    // Remove any stale file for this state (e.g. idle.png when writing idle.gif).
    let new_name = format!("{state}.{ext}");
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(&format!("{state}.")) && name != new_name {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    fs::write(dir.join(&new_name), &bytes)
        .map_err(|e| format!("avatar write failed: {e}"))?;

    let mut meta = load_meta(base_dir);
    meta.avatars.insert(state.to_string(), new_name);
    save_meta(base_dir, &meta)?;
    Ok(profile_from_meta(base_dir, &meta))
}

/// Remove the avatar file and JSON entry for `state` if present (idempotent).
pub fn delete_companion_avatar_from(base_dir: &Path, state: &str) -> Result<CompanionProfile, String> {
    let state = validate_avatar_state(state)?;
    let mut meta = load_meta(base_dir);
    if let Some(filename) = meta.avatars.remove(state) {
        let path = avatar_dir(base_dir).join(filename);
        if path.exists() {
            fs::remove_file(&path).map_err(|e| format!("avatar delete failed: {e}"))?;
        }
        save_meta(base_dir, &meta)?;
    }
    Ok(profile_from_meta(base_dir, &meta))
}

// ---------------------------------------------------------------------------
// Tauri command wrappers (same app_data_dir pattern as roles.rs / peer_mesh)
// ---------------------------------------------------------------------------

fn base_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))
}

#[tauri::command]
pub fn get_companion_profile(app: tauri::AppHandle) -> Result<CompanionProfile, String> {
    load_companion_profile_from(&base_dir(&app)?)
}

#[tauri::command]
pub fn save_companion_profile(
    app: tauri::AppHandle,
    companion_name: String,
    persona_prompt: String,
    completion_sound_enabled: bool,
) -> Result<CompanionProfile, String> {
    save_companion_profile_to(
        &base_dir(&app)?,
        &companion_name,
        &persona_prompt,
        completion_sound_enabled,
    )
}

#[tauri::command]
pub fn save_companion_avatar(
    app: tauri::AppHandle,
    state: String,
    data_url: String,
) -> Result<CompanionProfile, String> {
    save_companion_avatar_to(&base_dir(&app)?, &state, &data_url)
}

#[tauri::command]
pub fn delete_companion_avatar(app: tauri::AppHandle, state: String) -> Result<CompanionProfile, String> {
    delete_companion_avatar_from(&base_dir(&app)?, &state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    // 1x1 transparent PNG data URL for round-trip tests.
    const TINY_PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const TINY_GIF: &str = "data:image/gif;base64,R0lGODlhGAAMAEQAAP39/URE...";

    #[test]
    fn default_load_on_empty_dir() {
        let dir = tempdir().unwrap();
        let profile = load_companion_profile_from(dir.path()).unwrap();
        assert_eq!(profile.companion_name, "Iris");
        assert!(profile.persona_prompt.is_empty());
        assert!(profile.completion_sound_enabled);
        assert!(profile.avatars.is_empty());
    }

    #[test]
    fn save_profile_sanitizes_name_and_preserves_avatars() {
        let dir = tempdir().unwrap();
        // Seed an avatar first.
        save_companion_avatar_to(dir.path(), "idle", TINY_PNG).unwrap();
        // Blank name defaults to "Iris"; long name is capped at 40 chars.
        let p = save_companion_profile_to(dir.path(), "   ", "hello", false).unwrap();
        assert_eq!(p.companion_name, "Iris");
        assert_eq!(p.persona_prompt, "hello");
        assert!(!p.completion_sound_enabled);
        assert!(p.avatars.contains_key("idle"), "existing avatar entry preserved");
        let long = save_companion_profile_to(dir.path(), &"x".repeat(80), "", true).unwrap();
        assert_eq!(long.companion_name.len(), MAX_NAME_LEN);
    }

    #[test]
    fn avatar_roundtrip_extension_replacement_and_delete() {
        let dir = tempdir().unwrap();
        let p = save_companion_avatar_to(dir.path(), "idle", TINY_PNG).unwrap();
        let data_url = p.avatars.get("idle").expect("idle avatar present");
        assert!(data_url.starts_with("data:image/png;base64,"));
        assert_eq!(data_url.len(), TINY_PNG.len());

        // JSON stores only the filename, never raw base64.
        let json = fs::read_to_string(dir.path().join(PROFILE_FILE)).unwrap();
        assert!(json.contains("idle.png"));
        assert!(!json.contains("base64"));

        // Overwrite with a different extension: idle.png -> idle.gif.
        let gif_url = format!("data:image/gif;base64,{}", B64.encode([0u8; 8]));
        let p2 = save_companion_avatar_to(dir.path(), "idle", &gif_url).unwrap();
        assert!(p2.avatars.get("idle").unwrap().starts_with("data:image/gif;base64,"));
        assert!(!dir.path().join(AVATAR_DIR).join("idle.png").exists());
        assert!(dir.path().join(AVATAR_DIR).join("idle.gif").exists());
        let json2 = fs::read_to_string(dir.path().join(PROFILE_FILE)).unwrap();
        assert!(json2.contains("idle.gif"));
        assert!(!json2.contains("idle.png"));

        // Delete clears file + JSON entry.
        let _ = TINY_GIF;
        let p3 = delete_companion_avatar_from(dir.path(), "idle").unwrap();
        assert!(p3.avatars.is_empty());
        assert!(!dir.path().join(AVATAR_DIR).join("idle.gif").exists());
        let json3 = fs::read_to_string(dir.path().join(PROFILE_FILE)).unwrap();
        assert!(!json3.contains("idle"));
    }

    #[test]
    fn rejects_invalid_state_mime_and_oversized_payload() {
        let dir = tempdir().unwrap();
        // Path traversal state rejected.
        let err = save_companion_avatar_to(dir.path(), "../escape", TINY_PNG).unwrap_err();
        assert!(err.contains("invalid companion avatar state"));
        // Non-image MIME rejected.
        let err = parse_image_data_url("data:text/html;base64,PCFkb2N0eXA=").unwrap_err();
        assert!(err.contains("unsupported image MIME"));
        // Oversized payload (> 4 MiB decoded) rejected.
        let big = vec![0u8; MAX_AVATAR_BYTES + 1];
        let big_url = format!("data:image/png;base64,{}", B64.encode(&big));
        let err = parse_image_data_url(&big_url).unwrap_err();
        assert!(err.contains("byte cap"));
        // Empty payload rejected.
        assert!(parse_image_data_url("data:image/png;base64,").is_err());
    }
}