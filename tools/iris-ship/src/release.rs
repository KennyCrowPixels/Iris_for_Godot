//! `iris-ship release` — semver validation, cross-file version sync,
//! tagging, and GitHub release creation.

use std::path::Path;

use crate::ops;

// ---------------------------------------------------------------------------
// Semver validation
// ---------------------------------------------------------------------------

/// Strict `X.Y.Z` with optional `-prerelease` / `+build` suffixes.
/// Prerelease/build identifiers: alphanumerics + dots + hyphens, must not
/// start or end with a dot/hyphen, no empty identifiers.
pub fn is_valid_semver(s: &str) -> bool {
    let (core, rest) = match s.split_once('+') {
        Some((c, r)) => (c, Some(r)),
        None => (s, None),
    };
    let (core, pre) = match core.split_once('-') {
        Some((c, r)) => (c, Some(r)),
        None => (core, None),
    };

    // core: three dot-separated numeric identifiers, no leading zeros
    // (unless the identifier is exactly "0").
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return false;
    }
    for p in &parts {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        if p.len() > 1 && p.starts_with('0') {
            return false;
        }
    }

    if let Some(pre) = pre {
        if !valid_identifiers(pre) {
            return false;
        }
    }
    if let Some(build) = rest {
        if !valid_identifiers(build) {
            return false;
        }
    }
    true
}

fn valid_identifiers(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    s.split('.').all(|id| {
        !id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
            && !id.starts_with('.')
            && !id.starts_with('-')
            && !id.ends_with('.')
            && !id.ends_with('-')
    })
}

// ---------------------------------------------------------------------------
// Version sync (pure string surgery; unit-tested on temp copies)
// ---------------------------------------------------------------------------

/// Replace the `"version": "…"` value in a JSON file (package.json /
/// tauri.conf.json). Returns the updated content.
pub fn sync_json_version(content: &str, semver: &str) -> Result<String, String> {
    replace_json_string_field(content, "version", semver)
}

fn replace_json_string_field(content: &str, key: &str, value: &str) -> Result<String, String> {
    let needle = format!("\"{key}\"");
    let idx = content
        .find(&needle)
        .ok_or_else(|| format!("field \"{key}\" not found"))?;
    let colon_rel = content[idx + needle.len()..]
        .find(':')
        .ok_or_else(|| format!("malformed JSON near \"{key}\""))?;
    let value_start = idx + needle.len() + colon_rel + 1;
    let after = &content[value_start..];
    let q1 = after
        .find('"')
        .ok_or_else(|| format!("expected string value for \"{key}\""))?;
    let q2 = 1 + q1 + after[q1 + 1..]
        .find('"')
        .ok_or_else(|| format!("unterminated string for \"{key}\""))?;
    let value_end = value_start + q2;
    let mut out = String::with_capacity(content.len() + value.len());
    out.push_str(&content[..value_start + q1 + 1]);
    out.push_str(value);
    out.push_str(&content[value_end..]);
    Ok(out)
}

/// Replace the `version = "…"` line in a Cargo.toml `[package]` section.
pub fn sync_cargo_version(content: &str, semver: &str) -> Result<String, String> {
    let mut in_package = false;
    let mut replaced = false;
    let mut out = String::with_capacity(content.len());
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_package = trimmed == "[package]";
            out.push_str(line);
            out.push('\n');
            continue;
        }
        if !replaced && in_package {
            if let Some(rest) = trimmed.strip_prefix("version") {
                if let Some(after_eq) = rest.trim_start().strip_prefix('=') {
                    if after_eq.trim().starts_with('"') {
                        out.push_str(&format!("version = \"{semver}\"\n"));
                        replaced = true;
                        continue;
                    }
                }
            }
        }
        out.push_str(line);
        out.push('\n');
    }
    if !replaced {
        return Err("no [package] version line found in Cargo.toml".into());
    }
    // Trim the extra trailing newline lines() adds when file didn't end with \n.
    while out.ends_with("\n\n") {
        out.pop();
    }
    Ok(out)
}

/// Sync <semver> across package.json, src-tauri/Cargo.toml, tauri.conf.json.
pub fn sync_versions(root: &Path, semver: &str) -> Result<(), String> {
    let app = ops::iris_app_dir(root);
    let files = [
        (app.join("package.json"), "package.json"),
        (app.join("src-tauri").join("Cargo.toml"), "Cargo.toml"),
        (app.join("src-tauri").join("tauri.conf.json"), "tauri.conf.json"),
    ];
    for (path, label) in &files {
        let content = std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read {label}: {e}"))?;
        let updated = if label.ends_with(".json") {
            sync_json_version(&content, semver)?
        } else {
            sync_cargo_version(&content, semver)?
        };
        std::fs::write(path, updated.as_bytes())
            .map_err(|e| format!("cannot write {label}: {e}"))?;
        eprintln!("  ✓ {label} → {semver}");
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Release pipeline
// ---------------------------------------------------------------------------

pub fn cmd_release(p: &crate::ops::Parsed) -> Result<(), String> {
    let root = ops::repo_root();
    let (semver, publish, install) = match &p.command {
        ops::Sub::Release { semver, publish, install } => (semver.clone(), *publish, *install),
        _ => return Err("cmd_release: wrong command".into()),
    };

    if !is_valid_semver(&semver) {
        return Err(format!("'{semver}' is not valid semver (expected X.Y.Z[-pre][+build])"));
    }

    // 1. Clean tree gate
    eprintln!("── release gates ────────────────────────────");
    if !ops::git_status_clean(&root) {
        return Err("git status is not clean — commit or stash changes before releasing".into());
    }
    ops::run_gates(&root)?;

    // 2. Version sync
    eprintln!("── version sync ─────────────────────────────");
    sync_versions(&root, &semver)?;

    // 3. Commit + tag
    let tag = format!("v{semver}");
    ops::run("git", &["add", "-A"], &root)?;
    ops::run("git", &["commit", "-m", &format!("chore(release): {tag}")], &root)?;
    ops::run("git", &["tag", "-a", &tag, "-m", &format!("Iris {tag}")], &root)?;
    eprintln!("  ✓ tagged {tag}");

    // 4. GitHub release (draft by default; --publish for public)
    if ops::have("gh") {
        let args: Vec<&str> = if publish {
            vec!["release", "create", &tag, "--generate-notes"]
        } else {
            vec!["release", "create", &tag, "--draft", "--generate-notes"]
        };
        match ops::run("gh", &args, &root) {
            Ok(_) => eprintln!("  ✓ {} GitHub release {tag}", if publish { "published" } else { "drafted" }),
            Err(e) => eprintln!("  ⚠ gh release failed ({e}); tag {tag} created locally — push manually"),
        }
    } else {
        eprintln!("  ⚠ `gh` not on PATH — skipping GitHub release; push {tag} manually");
    }

    // 5. Optional install from local build
    if install {
        eprintln!("── install from local build ─────────────────");
        let parsed = ops::parse_args(&[
            "install".to_string(),
            "--local".to_string(),
            "--skip-gates".to_string(),
        ])?;
        ops::cmd_install(&parsed)?;
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    // ---- semver validation ----

    #[test]
    fn valid_semvers() {
        for s in ["0.3.6", "1.0.0", "0.3.6-alpha.0", "1.2.3-rc.1", "1.0.0+build.5", "10.20.30-alpha+sha.f999065"] {
            assert!(is_valid_semver(s), "expected valid: {s}");
        }
    }

    #[test]
    fn invalid_semvers() {
        for s in ["", "1", "1.2", "1.2.3.4", "v1.2.3", "1.2.3-", "1.2.3-..", "01.2.3", "1.02.3", "a.b.c", "1.2.3 ", "1.2.3+b..c"] {
            assert!(!is_valid_semver(s), "expected invalid: {s}");
        }
    }

    // ---- version sync on temp copies ----

    fn write_tmp(name: &str, content: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("iris-ship-rel-{name}-{}", ops::unix_now()));
        std::fs::write(&path, content).unwrap();
        path
    }

    #[test]
    fn sync_package_json_version() {
        let src = r#"{
  "name": "iris-app",
  "private": true,
  "version": "0.3.6-alpha.0",
  "type": "module"
}
"#;
        let tmp = write_tmp("pkg.json", src);
        let out = sync_json_version(&std::fs::read_to_string(&tmp).unwrap(), "9.8.7").unwrap();
        assert!(out.contains("\"version\": \"9.8.7\""));
        assert!(!out.contains("0.3.6-alpha.0"));
        assert!(out.contains("\"name\": \"iris-app\"")); // rest untouched
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn sync_tauri_conf_version() {
        let src = r#"{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "iris-app",
  "version": "0.3.6-alpha.0",
  "identifier": "com.pixelcrowgames.iris-app"
}
"#;
        let tmp = write_tmp("tauri.json", src);
        let out = sync_json_version(&std::fs::read_to_string(&tmp).unwrap(), "2.0.0").unwrap();
        assert!(out.contains("\"version\": \"2.0.0\""));
        assert!(out.contains("\"productName\": \"iris-app\""));
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn sync_cargo_toml_version() {
        let src = r#"[package]
name = "iris-app"
version = "0.3.6-alpha.0"
edition = "2021"

[dependencies]
tauri = { version = "2", features = [] }
"#;
        let tmp = write_tmp("cargo.toml", src);
        let out = sync_cargo_version(&std::fs::read_to_string(&tmp).unwrap(), "3.2.1").unwrap();
        assert!(out.contains("version = \"3.2.1\""));
        assert!(out.contains("name = \"iris-app\""));
        // Only the [package] version was changed; dependency version untouched
        assert_eq!(out.matches("version = \"3.2.1\"").count(), 1);
        assert!(out.contains("tauri = { version = \"2\", features = [] }"));
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn sync_cargo_toml_rejects_missing_package() {
        let bad = "[dependencies]\nfoo = \"1.0\"\n";
        assert!(sync_cargo_version(bad, "1.0.0").is_err());
    }

    #[test]
    fn sync_json_rejects_missing_field() {
        assert!(sync_json_version("{\"name\": \"x\"}", "1.0.0").is_err());
    }
}
