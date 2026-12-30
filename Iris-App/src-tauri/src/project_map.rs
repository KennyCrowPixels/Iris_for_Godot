// PC-3: Zero-token Rust project map module.
// Builds a structural index of a project directory so the agent can reason about
// layout, stacks, docs and key symbols WITHOUT burning tokens on file reads.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileSymbols {
    pub path: String,
    pub symbols: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMap {
    pub root_path: String,
    pub detected_stacks: Vec<String>,
    pub doc_files: Vec<String>,
    pub directory_conventions: Vec<String>,
    pub entrypoints: Vec<String>,
    pub key_symbols: Vec<FileSymbols>,
    pub total_files_scanned: usize,
    pub is_mostly_empty: bool,
    pub prompt_summary: String,
}

/// Directories skipped during the deterministic walk.
const SKIP_DIRS: &[&str] = &[
    ".git",
    "target",
    "node_modules",
    "dist",
    "build",
    "Builds",
    ".godot",
    ".import",
    "iris_memory",
];

/// Files skipped during the deterministic walk.
const SKIP_FILES: &[&str] = &[".DS_Store"];

/// Max walk depth (root = depth 0).
const MAX_DEPTH: usize = 5;
/// Hard cap on scanned files.
const MAX_FILES: usize = 1500;
/// Max symbols extracted per file.
const MAX_SYMBOLS_PER_FILE: usize = 8;
/// Max files included in key_symbols.
const MAX_KEY_FILES: usize = 30;
/// Default prompt block size.
const DEFAULT_PROMPT_MAX_CHARS: usize = 2400;

fn is_skipped_dir(name: &str) -> bool {
    SKIP_DIRS.contains(&name)
}

fn is_skipped_file(name: &str) -> bool {
    if SKIP_FILES.contains(&name) {
        return true;
    }
    // *.checkpoint.* glob
    name.starts_with('.') && name.contains(".checkpoint.")
}

/// Deterministic recursive walk collecting file paths relative to root.
fn walk_files(root: &Path, dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > MAX_DEPTH || out.len() >= MAX_FILES {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let mut children: Vec<fs::DirEntry> = Vec::new();
    for entry in entries.flatten() {
        children.push(entry);
    }
    // Deterministic order: sort by file name.
    children.sort_by_key(|e| e.file_name());
    for entry in children {
        if out.len() >= MAX_FILES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_skipped_file(&name) {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if is_skipped_dir(&name) {
                continue;
            }
            walk_files(root, &path, depth + 1, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

fn rel_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn detect_stacks(files: &[String]) -> Vec<String> {
    let mut stacks: Vec<String> = Vec::new();
    if files.iter().any(|f| f == "project.godot") {
        stacks.push("godot".to_string());
    }
    if files.iter().any(|f| f == "Cargo.toml") {
        stacks.push("rust".to_string());
    }
    if files.iter().any(|f| f == "package.json") {
        stacks.push("node_ts".to_string());
    }
    if files.iter().any(|f| f == "pyproject.toml") {
        stacks.push("python".to_string());
    }
    stacks.sort();
    stacks
}

fn collect_doc_files(files: &[String]) -> Vec<String> {
    let mut docs: Vec<String> = Vec::new();
    for f in files {
        let lower = f.to_lowercase();
        let name = lower.rsplit('/').next().unwrap_or("");
        if name == "agents.md" || name == "architecture.md" || name == "readme.md" {
            docs.push(f.clone());
        } else if lower.starts_with(".iris/rules/") && name.ends_with(".md") {
            docs.push(f.clone());
        }
    }
    docs.sort();
    docs
}

fn collect_entrypoints(files: &[String]) -> Vec<String> {
    const NAMES: &[&str] = &[
        "main.rs",
        "lib.rs",
        "main.gd",
        "index.ts",
        "index.tsx",
        "index.js",
        "main.ts",
        "main.tsx",
        "main.js",
        "main.py",
    ];
    let mut eps: Vec<String> = Vec::new();
    for f in files {
        let name = f.rsplit('/').next().unwrap_or("");
        if NAMES.contains(&name) {
            // Prefer shallowest entrypoints.
            eps.push(f.clone());
        }
    }
    eps.sort_by_key(|f| (f.matches('/').count(), f.clone()));
    eps.into_iter().take(10).collect()
}

/// Top-level and 2nd-level directory conventions with file counts,
/// e.g. "scenes/ (8 .tscn)".
fn collect_directory_conventions(files: &[String]) -> Vec<String> {
    // dir -> (total count, extension counts)
    let mut counts: BTreeMap<String, (usize, BTreeMap<String, usize>)> = BTreeMap::new();
    for f in files {
        let parts: Vec<&str> = f.split('/').collect();
        if parts.len() < 2 {
            continue;
        }
        let ext = parts
            .last()
            .and_then(|n| n.rsplit_once('.').map(|(_, e)| e.to_string()))
            .unwrap_or_else(|| "(noext)".to_string());
        // Top-level dir
        let top = parts[0].to_string();
        let top_entry = counts.entry(top.clone()).or_insert_with(|| (0, BTreeMap::new()));
        top_entry.0 += 1;
        *top_entry.1.entry(ext.clone()).or_insert(0) += 1;
        // 2nd-level dir
        if parts.len() >= 3 {
            let second = format!("{}/", parts[0..2].join("/"));
            let sec_entry = counts.entry(second).or_insert_with(|| (0, BTreeMap::new()));
            sec_entry.0 += 1;
            *sec_entry.1.entry(ext).or_insert(0) += 1;
        }
    }
    let mut out: Vec<String> = Vec::new();
    for (dir, (count, exts)) in counts.iter() {
        let mut ext_strs: Vec<String> = exts
            .iter()
            .map(|(e, c)| format!("{c} .{e}"))
            .collect();
        ext_strs.sort();
        let suffix = if ext_strs.len() > 3 {
            format!("{}, +{}", ext_strs[..3].join(", "), ext_strs.len() - 3)
        } else {
            ext_strs.join(", ")
        };
        out.push(format!("{dir}/ ({count} files: {suffix})"));
    }
    out
}

fn extract_symbols(rel: &str, content: &str) -> Vec<String> {
    let mut symbols: Vec<String> = Vec::new();
    let lower = rel.to_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, e)| e.to_string()).unwrap_or_default();
    for line in content.lines() {
        if symbols.len() >= MAX_SYMBOLS_PER_FILE {
            break;
        }
        match ext.as_str() {
            "gd" => {
                if let Some(rest) = line.trim().strip_prefix("class_name ") {
                    symbols.push(format!("class {}", rest.trim()));
                } else if let Some(rest) = line.trim().strip_prefix("extends ") {
                    symbols.push(format!("extends {}", rest.trim()));
                } else if let Some(rest) = line.trim().strip_prefix("func ") {
                    let name = rest.split('(').next().unwrap_or("").trim();
                    symbols.push(format!("func {name}"));
                }
            }
            "rs" => {
                let t = line.trim();
                if let Some(rest) = t.strip_prefix("pub fn ") {
                    let name = rest.split('(').next().unwrap_or("").trim();
                    symbols.push(format!("pub fn {name}"));
                } else if let Some(rest) = t.strip_prefix("pub struct ") {
                    let name = rest.split(['(', '<', ';', '{']).next().unwrap_or("").trim();
                    symbols.push(format!("pub struct {name}"));
                } else if let Some(rest) = t.strip_prefix("pub enum ") {
                    let name = rest.split(['(', '<', '{']).next().unwrap_or("").trim();
                    symbols.push(format!("pub enum {name}"));
                }
            }
            "ts" | "tsx" | "js" | "mjs" => {
                let t = line.trim();
                for prefix in [
                    "export function ",
                    "export const ",
                    "export type ",
                    "export interface ",
                    "export default ",
                ] {
                    if let Some(rest) = t.strip_prefix(prefix) {
                        let name: String = rest
                            .chars()
                            .take_while(|c| {
                                c.is_alphanumeric() || *c == '_' || *c == '$'
                            })
                            .collect();
                        if name.is_empty() {
                            symbols.push(prefix.trim_end().to_string());
                        } else {
                            symbols.push(format!("{} {name}", prefix.trim_end()));
                        }
                        break;
                    }
                }
            }
            "tscn" => {
                let t = line.trim();
                if t.starts_with("[node ") {
                    // Parse [node name="..." type="..." ...]
                    let mut name = String::new();
                    let mut node_type = String::new();
                    let mut in_name = false;
                    let mut in_type = false;
                    let bytes = t.as_bytes();
                    let mut i = 0;
                    while i < bytes.len() {
                        if !in_name && !in_type {
                            if t[i..].starts_with("name=\"") {
                                i += 6;
                                in_name = true;
                                continue;
                            }
                            if t[i..].starts_with("type=\"") {
                                i += 6;
                                in_type = true;
                                continue;
                            }
                        } else if bytes[i] == b'"' {
                            if in_name {
                                in_name = false;
                            } else {
                                in_type = false;
                            }
                        } else if in_name {
                            name.push(bytes[i] as char);
                        } else if in_type {
                            node_type.push(bytes[i] as char);
                        }
                        i += 1;
                    }
                    if !name.is_empty() {
                        if node_type.is_empty() {
                            symbols.push(format!("node {name}"));
                        } else {
                            symbols.push(format!("node {name} ({node_type})"));
                        }
                    }
                }
            }
            _ => {}
        }
    }
    symbols
}

fn collect_key_symbols(root: &Path, files: &[String]) -> Vec<FileSymbols> {
    let mut out: Vec<FileSymbols> = Vec::new();
    // Scan shallow files first, prioritising symbol-bearing extensions.
    let mut candidates: Vec<(usize, String)> = files
        .iter()
        .filter(|f| {
            let lower = f.to_lowercase();
            lower.ends_with(".gd")
                || lower.ends_with(".rs")
                || lower.ends_with(".ts")
                || lower.ends_with(".tsx")
                || lower.ends_with(".js")
                || lower.ends_with(".mjs")
                || lower.ends_with(".tscn")
        })
        .map(|f| (f.matches('/').count(), f.clone()))
        .collect();
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    candidates.truncate(MAX_KEY_FILES);
    for (_, rel) in candidates {
        let full = root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let content = match fs::read_to_string(&full) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let symbols = extract_symbols(&rel, &content);
        if !symbols.is_empty() {
            out.push(FileSymbols { path: rel, symbols });
        }
        if out.len() >= MAX_KEY_FILES {
            break;
        }
    }
    out
}

/// Build the full structural map for `root`.
pub fn build_project_map(root: &Path) -> Result<ProjectMap, String> {
    if !root.is_dir() {
        return Err(format!(
            "project map root is not an existing directory: {}",
            root.display()
        ));
    }
    let mut abs_files: Vec<PathBuf> = Vec::new();
    walk_files(root, root, 0, &mut abs_files);
    let files: Vec<String> = abs_files
        .iter()
        .map(|p| rel_path(root, p))
        .collect();
    let total_files_scanned = files.len();
    let is_mostly_empty = total_files_scanned == 0;

    let detected_stacks = detect_stacks(&files);
    let doc_files = collect_doc_files(&files);
    let directory_conventions = collect_directory_conventions(&files);
    let entrypoints = collect_entrypoints(&files);
    let key_symbols = collect_key_symbols(root, &files);

    let mut map = ProjectMap {
        root_path: root.to_string_lossy().into_owned(),
        detected_stacks,
        doc_files,
        directory_conventions,
        entrypoints,
        key_symbols,
        total_files_scanned,
        is_mostly_empty,
        prompt_summary: String::new(),
    };
    map.prompt_summary = render_project_map_prompt_block(&map, DEFAULT_PROMPT_MAX_CHARS);
    Ok(map)
}

/// Render a compact prompt block for the agent, truncated to `max_chars`
/// bytes-boundary-safe on UTF-8.
pub fn render_project_map_prompt_block(map: &ProjectMap, max_chars: usize) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("PROJECT MAP: {}", map.root_path));
    if map.is_mostly_empty {
        lines.push("Project is mostly empty (no scannable files found).".to_string());
        return truncate_utf8(&lines.join("\n"), max_chars);
    }
    if !map.detected_stacks.is_empty() {
        lines.push(format!("Stacks: {}", map.detected_stacks.join(", ")));
    }
    lines.push(format!("Files scanned: {}", map.total_files_scanned));
    if !map.doc_files.is_empty() {
        lines.push(format!("Docs: {}", map.doc_files.join(", ")));
    }
    if !map.directory_conventions.is_empty() {
        lines.push("Directory conventions:".to_string());
        for c in map.directory_conventions.iter().take(15) {
            lines.push(format!("  - {c}"));
        }
    }
    if !map.entrypoints.is_empty() {
        lines.push(format!("Entrypoints: {}", map.entrypoints.join(", ")));
    }
    if !map.key_symbols.is_empty() {
        lines.push("Key symbols:".to_string());
        for fs_ in map.key_symbols.iter().take(12) {
            lines.push(format!("  {} -> {}", fs_.path, fs_.symbols.join(", ")));
        }
    }
    truncate_utf8(&lines.join("\n"), max_chars)
}

/// Truncate to at most `max_chars` UTF-8 characters, never splitting a char boundary.
fn truncate_utf8(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let byte_idx = s
        .char_indices()
        .nth(max_chars)
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    s[..byte_idx].to_string()
}

/// Tauri command: build the project map for `root_path`.
#[tauri::command]
pub fn get_project_map(root_path: String) -> Result<ProjectMap, String> {
    let path = PathBuf::from(&root_path);
    if !path.exists() {
        return Err(format!("path does not exist: {root_path}"));
    }
    if !path.is_dir() {
        return Err(format!("path is not a directory: {root_path}"));
    }
    build_project_map(&path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn make_godot_fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        fs::create_dir_all(root.join("scenes")).unwrap();
        fs::create_dir_all(root.join("scripts")).unwrap();
        fs::create_dir_all(root.join(".godot")).unwrap();
        fs::write(root.join("project.godot"), "[application]\nconfig/version=4.3\n").unwrap();
        fs::write(root.join("ARCHITECTURE.md"), "# Architecture\n").unwrap();
        fs::write(
            root.join("scenes/main.tscn"),
            "[gd_scene load_steps=2 format=3]\n\n[node name=\"Main\" type=\"Node2D\"]\n[node name=\"Player\" type=\"CharacterBody2D\" parent=\".\"]\n",
        )
        .unwrap();
        fs::write(
            root.join("scripts/player.gd"),
            "extends CharacterBody2D\nclass_name Player\n\nfunc _ready():\n    pass\n\nfunc _physics_process(delta):\n    pass\n",
        )
        .unwrap();
        fs::write(root.join(".godot/ignored.txt"), "should be skipped").unwrap();
        dir
    }

    #[test]
    fn godot_fixture_detected() {
        let dir = make_godot_fixture();
        let map = build_project_map(dir.path()).expect("build map");
        assert!(map.detected_stacks.contains(&"godot".to_string()));
        assert!(map.doc_files.iter().any(|d| d == "ARCHITECTURE.md"));
        assert!(map
            .directory_conventions
            .iter()
            .any(|c| c.starts_with("scenes/") && c.contains(".tscn")));
        assert!(map
            .directory_conventions
            .iter()
            .any(|c| c.starts_with("scripts/") && c.contains(".gd")));
        // .godot/ must be skipped entirely.
        assert!(!map
            .directory_conventions
            .iter()
            .any(|c| c.contains(".godot")));
        assert!(!map
            .key_symbols
            .iter()
            .any(|f| f.path.contains(".godot")));
        assert_eq!(map.total_files_scanned, 4);
        // Symbols from player.gd
        let player = map
            .key_symbols
            .iter()
            .find(|f| f.path == "scripts/player.gd")
            .expect("player.gd symbols");
        assert!(player.symbols.iter().any(|s| s == "class Player"));
        assert!(player.symbols.iter().any(|s| s == "func _ready"));
        // Symbols from main.tscn
        let scene = map
            .key_symbols
            .iter()
            .find(|f| f.path == "scenes/main.tscn")
            .expect("main.tscn symbols");
        assert!(scene.symbols.iter().any(|s| s.contains("Main (Node2D)")));
        assert!(!map.is_mostly_empty);
        assert!(!map.prompt_summary.is_empty());
    }

    #[test]
    fn empty_dir_is_mostly_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        let map = build_project_map(dir.path()).expect("build map");
        assert!(map.is_mostly_empty);
        assert_eq!(map.total_files_scanned, 0);
        assert!(map.prompt_summary.contains("mostly empty"));
    }

    #[test]
    fn prompt_block_respects_max_chars_multibyte() {
        let dir = make_godot_fixture();
        // Add a file with heavy multi-byte content so naive byte truncation would panic.
        let multibyte_name = "é".repeat(50);
        fs::write(dir.path().join("scenes").join(&multibyte_name).with_extension("tscn"), "x").unwrap();
        let map = build_project_map(dir.path()).expect("build map");
        for max in [0usize, 1, 10, 100, 2400] {
            let block = render_project_map_prompt_block(&map, max);
            assert!(block.chars().count() <= max, "exceeded max_chars={max}");
        }
    }

    #[test]
    fn command_validates_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let ok = get_project_map(dir.path().to_string_lossy().into_owned());
        assert!(ok.is_ok());
        let missing = get_project_map("Z:\\definitely\\not\\a\\real\\path".to_string());
        assert!(missing.is_err());
        // A file (not a directory) must be rejected.
        let f = dir.path().join("project.godot");
        fs::write(&f, "x").unwrap();
        let not_dir = get_project_map(f.to_string_lossy().into_owned());
        assert!(not_dir.is_err());
    }
}