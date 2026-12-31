// Standalone companion chime policy (PC-20)
#![allow(dead_code)]

//! PC-20: Validation & preset helpers for the companion completion chime.
//!
//! Pure policy logic only: upload validation (format / size / duration caps)
//! and playback-source resolution. No disk or Tauri access here; callers
//! (e.g. `companion_store.rs` wiring in a later phase) decide what
//! `custom_file_exists` means.

use serde::{Deserialize, Serialize};

/// 1.5 MiB decoded cap for a single custom chime payload.
pub const MAX_CHIME_BYTES: usize = 1_572_864;

/// Hard cap on custom chime duration.
pub const MAX_CHIME_DURATION_SECS: f64 = 5.0;

/// Supported chime formats (lowercase extensions and `audio/*` MIME types).
const SUPPORTED_EXTENSIONS: &[&str] = &["wav", "mp3", "ogg", "m4a"];

/// Chime preferences persisted alongside the companion profile.
/// camelCase serde to match the existing `CompanionProfile` DTO convention.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ChimePrefs {
    /// Master toggle; defaults to `true`.
    pub enabled: bool,
    /// Optional custom asset filename (extension checked at upload time).
    pub custom_asset_name: Option<String>,
    /// Optional custom chime duration in seconds (validated <= 5.0).
    pub duration_secs: Option<f64>,
}

impl Default for ChimePrefs {
    fn default() -> Self {
        Self {
            enabled: true,
            custom_asset_name: None,
            duration_secs: None,
        }
    }
}

/// Validate a candidate chime upload.
///
/// - `mime_or_ext`: either a MIME type (`audio/wav`, `audio/mpeg`, ...) or a
///   bare file extension (`wav`, `mp3`, `ogg`, `m4a`), case-insensitive.
/// - `byte_len`: decoded payload size; must be `> 0` and `<= MAX_CHIME_BYTES`.
/// - `duration_secs`: must be finite, `> 0.0` and `<= MAX_CHIME_DURATION_SECS`.
///
/// Returns `Ok(())` or a `&'static str` rejection reason suitable for direct
/// display in the UI toast.
pub fn validate_chime_upload(
    mime_or_ext: &str,
    byte_len: usize,
    duration_secs: f64,
) -> Result<(), &'static str> {
    let candidate = mime_or_ext.trim().to_ascii_lowercase();

    let format_ok = if let Some((_mime, ext)) = candidate.split_once('/') {
        // MIME form: accept `audio/*` types whose subtype maps to a supported
        // format (audio/wav, audio/mpeg, audio/ogg, audio/mp4, ...).
        if _mime != "audio" {
            false
        } else {
            SUPPORTED_EXTENSIONS
                .iter()
                .any(|e| ext.contains(e) || (*e == "mp3" && ext == "mpeg"))
                || ext == "mp4"
                || ext == "x-m4a"
        }
    } else {
        // Bare extension form.
        SUPPORTED_EXTENSIONS.contains(&candidate.as_str())
    };

    if !format_ok {
        return Err("unsupported chime format; use wav, mp3, ogg, or m4a");
    }
    if byte_len == 0 {
        return Err("chime file is empty");
    }
    if byte_len > MAX_CHIME_BYTES {
        return Err("chime file exceeds the 1.5 MB size limit");
    }
    if !duration_secs.is_finite() {
        return Err("chime duration must be a finite number");
    }
    if duration_secs <= 0.0 {
        return Err("chime duration must be greater than zero");
    }
    if duration_secs > MAX_CHIME_DURATION_SECS {
        return Err("chime duration exceeds the 5 second limit");
    }
    Ok(())
}

/// Resolve which playback source the companion should use right now.
///
/// - `"none"` when chimes are disabled.
/// - `"custom"` when enabled, an asset name is set, and the file exists.
/// - `"default_beep"` otherwise (enabled but no/missing custom asset).
pub fn resolve_playback_source(prefs: &ChimePrefs, custom_file_exists: bool) -> &'static str {
    if !prefs.enabled {
        "none"
    } else if prefs.custom_asset_name.is_some() && custom_file_exists {
        "custom"
    } else {
        "default_beep"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_prefs_are_enabled() {
        let prefs = ChimePrefs::default();
        assert!(prefs.enabled);
        assert!(prefs.custom_asset_name.is_none());
        assert!(prefs.duration_secs.is_none());
        // Deserialization of an empty JSON object must also default enabled.
        let parsed: ChimePrefs = serde_json::from_str("{}").unwrap();
        assert!(parsed.enabled);
    }

    #[test]
    fn accepts_supported_formats() {
        assert!(validate_chime_upload("wav", 1024, 1.0).is_ok());
        assert!(validate_chime_upload("MP3", 1024, 2.0).is_ok());
        assert!(validate_chime_upload("ogg", 1024, 5.0).is_ok());
        assert!(validate_chime_upload("m4a", 1024, 0.5).is_ok());
        assert!(validate_chime_upload("audio/wav", 1024, 1.0).is_ok());
        assert!(validate_chime_upload("audio/mpeg", 1024, 1.0).is_ok());
        assert!(validate_chime_upload("audio/ogg", 1024, 1.0).is_ok());
        assert!(validate_chime_upload("audio/mp4", 1024, 1.0).is_ok());
    }

    #[test]
    fn rejects_unsupported_format() {
        assert!(validate_chime_upload("flac", 1024, 1.0).is_err());
        assert!(validate_chime_upload("txt", 1024, 1.0).is_err());
        assert!(validate_chime_upload("video/mp4", 1024, 1.0).is_err());
        assert!(validate_chime_upload("", 1024, 1.0).is_err());
    }

    #[test]
    fn rejects_bad_size() {
        assert!(validate_chime_upload("wav", 0, 1.0).is_err());
        assert!(validate_chime_upload("wav", MAX_CHIME_BYTES + 1, 1.0).is_err());
        assert!(validate_chime_upload("wav", MAX_CHIME_BYTES, 1.0).is_ok());
    }

    #[test]
    fn rejects_bad_duration() {
        assert!(validate_chime_upload("wav", 1024, 0.0).is_err());
        assert!(validate_chime_upload("wav", 1024, -1.0).is_err());
        assert!(validate_chime_upload("wav", 1024, f64::NAN).is_err());
        assert!(validate_chime_upload("wav", 1024, f64::INFINITY).is_err());
        assert!(validate_chime_upload("wav", 1024, MAX_CHIME_DURATION_SECS + 0.1).is_err());
        assert!(validate_chime_upload("wav", 1024, MAX_CHIME_DURATION_SECS).is_ok());
    }

    #[test]
    fn playback_source_resolution() {
        // Disabled -> none, regardless of asset state.
        let disabled = ChimePrefs {
            enabled: false,
            custom_asset_name: Some("chime.wav".to_string()),
            duration_secs: Some(1.0),
        };
        assert_eq!(resolve_playback_source(&disabled, true), "none");
        assert_eq!(resolve_playback_source(&disabled, false), "none");

        // Enabled + asset + file exists -> custom.
        let with_asset = ChimePrefs {
            enabled: true,
            custom_asset_name: Some("chime.wav".to_string()),
            duration_secs: Some(1.0),
        };
        assert_eq!(resolve_playback_source(&with_asset, true), "custom");

        // Enabled + asset but file missing -> fallback.
        assert_eq!(resolve_playback_source(&with_asset, false), "default_beep");

        // Enabled, no asset -> default.
        let no_asset = ChimePrefs::default();
        assert_eq!(resolve_playback_source(&no_asset, true), "default_beep");
        assert_eq!(resolve_playback_source(&no_asset, false), "default_beep");
    }
}