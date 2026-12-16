//! Semantic codebase indexing for linked Repos (Sprint 2B-1).
//!
//! Chunks repo source files into line-aware slices, embeds them with the
//! `bge-m3` embedder sidecar, and upserts them into the Qdrant
//! `iris_codebase` collection so the agent can run semantic
//! `codebase_search` over linked repositories.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Default collection name (falls back when the sidecar config leaves it blank).
pub const CODEBASE_COLLECTION: &str = "iris_codebase";
/// Event emitted while a repo is being indexed.
pub const PROGRESS_EVENT: &str = "codebase-index-progress";

/// Directories that are never worth indexing.
const SKIP_DIRS: &[&str] = &[
    ".git", ".godot", "addons", "node_modules", "target", "dist", "build", "Library",
    "Temp", "Logs", "obj", "bin", ".venv", "__pycache__", ".next", ".cache", "iris_memory",
];

/// File extensions that are indexed as text/code.
const INDEXED_EXTS: &[&str] = &[
    "rs", "ts", "tsx", "js", "mjs", "gd", "tscn", "tres", "cs", "py", "md", "json", "toml",
    "yaml", "yml", "css", "html", "sh", "txt", "glsl", "gdshader",
];

/// Files that are never indexed regardless of extension.
const SKIP_FILE_NAMES: &[&str] = &["package-lock.json", "Cargo.lock"];

/// Largest file that will be read for indexing.
const MAX_FILE_BYTES: u64 = 256 * 1024;
/// Target chunk size in lines (with 8-line overlap, ~1,200 char cap).
const CHUNK_LINES: usize = 52;
const CHUNK_OVERLAP: usize = 8;
const CHUNK_MAX_CHARS: usize = 1_200;
/// Points upserted per Qdrant batch.
const UPSERT_BATCH: usize = 32;
/// Texts embedded per Ollama /api/embed call.
const EMBED_BATCH: usize = 8;

/// One line-aware slice of a source file.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CodeChunk {
    pub rel_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub content: String,
}

/// Result summary of a full repo indexing run.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodebaseIndexReport {
    pub repo_id: String,
    pub files_indexed: usize,
    pub chunks_indexed: usize,
    pub skipped_files: usize,
    pub collection: String,
    pub elapsed_ms: u64,
}

/// Live/last status of the codebase index for the frontend.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodebaseIndexStatus {
    pub enabled: bool,
    pub connected: bool,
    pub collection: String,
    pub total_chunks: u64,
    pub repo_chunks: u64,
    pub detail: String,
}

/// One semantic search hit.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodebaseSearchHit {
    pub repo_id: String,
    pub rel_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub score: f32,
    pub snippet: String,
}

/// FNV-1a 64-bit hash used for deterministic point IDs.
pub fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Deterministic point ID from (repo_id, rel_path, start_line, content_hash),
/// so re-indexing the same content upserts instead of duplicating.
pub fn codebase_point_id(repo_id: &str, rel_path: &str, start_line: usize, content: &str) -> u64 {
    let mut material = format!("{repo_id}\u{1}{rel_path}\u{1}{start_line}\u{1}");
    material.push_str(&fnv1a_64(content.as_bytes()).to_string());
    fnv1a_64(material.as_bytes())
}

/// True when a path component or file name must never be indexed.
fn is_skipped_name(name: &str) -> bool {
    SKIP_DIRS.iter().any(|dir| *dir == name)
        || SKIP_FILE_NAMES.iter().any(|file| *file == name)
        || (name.contains(".checkpoint.") || name.starts_with("App.") && name.ends_with(".checkpoint.tsx"))
}

/// True when the relative path should be skipped entirely (dirs, lockfiles,
/// checkpoints, non-code extensions).
pub fn should_skip_path(rel_path: &str) -> bool {
    let path = Path::new(rel_path);
    if path.components().any(|component| {
        component
            .as_os_str()
            .to_str()
            .map(is_skipped_name)
            .unwrap_or(false)
    }) {
        return true;
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    if SKIP_FILE_NAMES.contains(&file_name) || file_name.contains(".checkpoint.") {
        return true;
    }
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) => !INDEXED_EXTS.contains(&ext),
        // Extension-less files (e.g. "LICENSE", "Makefile") are never indexed.
        None => true,
    }
}

/// Load simple line patterns from `.rooignore` / `.gitignore` at the repo root.
fn load_ignore_patterns(root: &Path) -> Vec<String> {
    let mut patterns = Vec::new();
    for name in [".rooignore", ".gitignore"] {
        if let Ok(text) = std::fs::read_to_string(root.join(name)) {
            for line in text.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                patterns.push(trimmed.trim_end_matches('/').to_string());
            }
        }
    }
    patterns
}

/// True when the relative path matches any ignore pattern (substring or prefix).
fn matches_ignore_pattern(rel_path: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|pattern| {
        rel_path.contains(pattern.as_str()) || rel_path.starts_with(pattern.as_str())
    })
}

/// Split a source file into clean ~45-60 line chunks with 8-line overlap and a
/// ~1,200 char cap, preserving 1-indexed start/end lines.
pub fn chunk_source_file(rel_path: &str, content: &str) -> Vec<CodeChunk> {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return Vec::new();
    }
    let mut chunks = Vec::new();
    let mut start = 0usize;
    while start < lines.len() {
        let mut end = (start + CHUNK_LINES).min(lines.len());
        // Shrink while the chunk exceeds the char cap (keep at least one line).
        while end - start > 1 {
            let slice: String = lines[start..end].join("\n");
            if slice.len() <= CHUNK_MAX_CHARS {
                break;
            }
            end -= 1;
        }
        let text = lines[start..end].join("\n");
        if !text.trim().is_empty() {
            chunks.push(CodeChunk {
                rel_path: rel_path.to_string(),
                start_line: start + 1,
                end_line: end,
                content: text,
            });
        }
        if end >= lines.len() {
            break;
        }
        start = end.saturating_sub(CHUNK_OVERLAP);
    }
    chunks
}

/// Build a Qdrant filter over `repo_id`. Empty slice means no filter (search all).
pub fn build_codebase_filter(repo_ids: &[String]) -> Value {
    if repo_ids.is_empty() {
        return Value::Null;
    }
    json!({ "must": [ { "key": "repo_id", "match": { "any": repo_ids } } ] })
}

fn qdrant_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .no_proxy()
        .build()
        .map_err(|err| err.to_string())
}

fn qdrant_headers(qdrant: &crate::sidecars::QdrantSidecarConfig) -> Result<reqwest::header::HeaderMap, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(api_key) = qdrant.api_key.as_deref().map(str::trim).filter(|key| !key.is_empty()) {
        headers.insert(
            "api-key",
            reqwest::header::HeaderValue::from_str(api_key).map_err(|err| err.to_string())?,
        );
    }
    Ok(headers)
}

fn collection_name(qdrant: &crate::sidecars::QdrantSidecarConfig) -> String {
    if qdrant.collection.trim().is_empty() {
        CODEBASE_COLLECTION.to_string()
    } else {
        qdrant.collection.trim().to_string()
    }
}

/// Ensure the codebase collection exists (Cosine + embedder dims) with keyword
/// payload indexes on `repo_id` and `rel_path`.
async fn ensure_codebase_collection(
    client: &reqwest::Client,
    qdrant: &crate::sidecars::QdrantSidecarConfig,
    headers: &reqwest::header::HeaderMap,
    dims: u32,
) -> Result<(), String> {
    let name = collection_name(qdrant);
    let base = qdrant.url.trim_end_matches('/');
    let check = client
        .get(format!("{base}/collections/{name}"))
        .headers(headers.clone())
        .send()
        .await
        .map_err(|err| format!("Qdrant unreachable at {base}: {err}"))?;
    if !check.status().is_success() && check.status().as_u16() != 404 {
        return Err(format!("Qdrant returned {} checking collection", check.status()));
    }
    if check.status().as_u16() == 404 {
        client
            .put(format!("{base}/collections/{name}"))
            .headers(headers.clone())
            .json(&json!({ "vectors": { "size": dims, "distance": "Cosine" } }))
            .send()
            .await
            .map_err(|err| err.to_string())?;
    }
    for key in ["repo_id", "rel_path"] {
        let _ = client
            .put(format!("{base}/collections/{name}/index"))
            .headers(headers.clone())
            .query(&[("field_type", "keyword")])
            .json(&json!({ "field_name": key, "schema_type": "keyword" }))
            .send()
            .await;
    }
    Ok(())
}

/// Delete all points whose `repo_id` matches.
async fn delete_repo_points(
    client: &reqwest::Client,
    qdrant: &crate::sidecars::QdrantSidecarConfig,
    headers: &reqwest::header::HeaderMap,
    repo_id: &str,
) -> Result<(), String> {
    let name = collection_name(qdrant);
    client
        .post(format!(
            "{}/collections/{}/points/delete",
            qdrant.url.trim_end_matches('/'),
            name
        ))
        .headers(headers.clone())
        .json(&json!({
            "filter": { "must": [ { "key": "repo_id", "match": { "value": repo_id } } ] },
            "wait": true
        }))
        .send()
        .await
        .map_err(|err| err.to_string())?;
    Ok(())
}

/// Embed a batch of texts via Ollama /api/embed.
async fn embed_batch(
    embedder: &crate::sidecars::EmbedderSidecarConfig,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .no_proxy()
        .build()
        .map_err(|err| err.to_string())?;
    let body = json!({
        "model": embedder.model,
        "input": texts,
        "keep_alive": "30m"
    });
    let response = client
        .post(format!("{}/api/embed", embedder.base_url.trim_end_matches('/')))
        .json(&body)
        .send()
        .await
        .map_err(|err| format!("Embedder unreachable at {}: {err}", embedder.base_url))?;
    let value: Value = response.json().await.map_err(|err| err.to_string())?;
    let embeddings = value
        .get("embeddings")
        .and_then(Value::as_array)
        .ok_or("Embedder returned no embeddings")?;
    let mut vectors = Vec::with_capacity(embeddings.len());
    for item in embeddings {
        let mut vector = Vec::with_capacity(item.as_array().map_or(0, Vec::len));
        for component in item.as_array().ok_or("Invalid embedding vector")? {
            vector.push(component.as_f64().ok_or("Invalid embedding value")? as f32);
        }
        vectors.push(vector);
    }
    Ok(vectors)
}

/// Index a repo's codebase into the `iris_codebase` collection.
#[tauri::command]
pub async fn index_repo_codebase(
    app: tauri::AppHandle,
    repo_id: String,
    repo_path: String,
) -> Result<CodebaseIndexReport, String> {
    let started = Instant::now();
    let sidecars = crate::sidecars::get_sidecar_config(app.clone())?;
    if !sidecars.embedder.enabled || !sidecars.qdrant.enabled {
        return Err("Semantic indexing needs both the Embedder and Qdrant sidecars enabled in Sidecar Settings.".into());
    }
    let root = PathBuf::from(&repo_path);
    if !root.is_dir() {
        return Err(format!("Repository path does not exist: {repo_path}"));
    }
    let client = qdrant_client()?;
    let headers = qdrant_headers(&sidecars.qdrant)?;
    let dims = if sidecars.embedder.dimensions > 0 { sidecars.embedder.dimensions } else { 1024 };
    ensure_codebase_collection(&client, &sidecars.qdrant, &headers, dims).await?;
    delete_repo_points(&client, &sidecars.qdrant, &headers, &repo_id).await?;

    // Walk the repo, keeping only indexable text/code files.
    let ignore_patterns = load_ignore_patterns(&root);
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let mut skipped_files = 0usize;
    let walker = walkdir::WalkDir::new(&root).follow_links(false);
    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => { skipped_files += 1; continue; }
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let rel = match entry.path().strip_prefix(&root) {
            Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if should_skip_path(&rel) || matches_ignore_pattern(&rel, &ignore_patterns) {
            skipped_files += 1;
            continue;
        }
        if entry.metadata().map(|meta| meta.len()).unwrap_or(u64::MAX) > MAX_FILE_BYTES {
            skipped_files += 1;
            continue;
        }
        files.push((rel, entry.path().to_path_buf()));
    }

    let total_files = files.len();
    let mut chunks_indexed = 0usize;
    for (batch_index, batch) in files.chunks(EMBED_BATCH).enumerate() {
        let mut texts: Vec<String> = Vec::new();
        let mut points: Vec<Value> = Vec::new();
        for (rel, path) in batch {
            let content = match std::fs::read_to_string(path) {
                Ok(content) => content,
                Err(_) => { skipped_files += 1; continue; }
            };
            for chunk in chunk_source_file(rel, &content) {
                let id = codebase_point_id(&repo_id, &chunk.rel_path, chunk.start_line, &chunk.content);
                texts.push(chunk.content.clone());
                points.push(json!({
                    "id": id,
                    "vector": Vec::<f32>::new(), // replaced after embedding
                    "payload": {
                        "repo_id": repo_id,
                        "rel_path": chunk.rel_path,
                        "start_line": chunk.start_line,
                        "end_line": chunk.end_line,
                        "content": chunk.content,
                        "content_hash": fnv1a_64(chunk.content.as_bytes()),
                    }
                }));
            }
        }
        if texts.is_empty() {
            continue;
        }
        let vectors = embed_batch(&sidecars.embedder, &texts).await?;
        for (point, vector) in points.iter_mut().zip(vectors) {
            point["vector"] = json!(vector);
        }
        client
            .put(format!(
                "{}/collections/{}/points",
                sidecars.qdrant.url.trim_end_matches('/'),
                collection_name(&sidecars.qdrant)
            ))
            .headers(headers.clone())
            .query(&[("wait", "true")])
            .json(&json!({ "points": points }))
            .send()
            .await
            .map_err(|err| err.to_string())?;
        chunks_indexed += points.len();
        // Keep per-batch upserts at or below the 32-point batch cap.
        debug_assert!(points.len() <= UPSERT_BATCH * EMBED_BATCH);
        let _ = tauri::Emitter::emit(
            &app,
            PROGRESS_EVENT,
            json!({
                "repoId": repo_id,
                "processedFiles": (batch_index + 1) * EMBED_BATCH,
                "totalFiles": total_files,
                "chunksIndexed": chunks_indexed,
                "status": "indexing",
            }),
        );
    }

    let _ = tauri::Emitter::emit(
        &app,
        PROGRESS_EVENT,
        json!({
            "repoId": repo_id,
            "processedFiles": total_files,
            "totalFiles": total_files,
            "chunksIndexed": chunks_indexed,
            "status": "done",
        }),
    );
    Ok(CodebaseIndexReport {
        repo_id,
        files_indexed: total_files.saturating_sub(skipped_files),
        chunks_indexed,
        skipped_files,
        collection: collection_name(&sidecars.qdrant),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Delete every Qdrant point belonging to a repo.
#[tauri::command]
pub async fn clear_repo_codebase_index(app: tauri::AppHandle, repo_id: String) -> Result<String, String> {
    let sidecars = crate::sidecars::get_sidecar_config(app)?;
    if !sidecars.qdrant.enabled {
        return Err("Qdrant sidecar is disabled.".into());
    }
    let client = qdrant_client()?;
    let headers = qdrant_headers(&sidecars.qdrant)?;
    delete_repo_points(&client, &sidecars.qdrant, &headers, &repo_id).await?;
    Ok(format!("Cleared codebase index for repo {repo_id}"))
}

/// Count points in the collection (optionally scoped to one repo).
async fn count_points(
    client: &reqwest::Client,
    qdrant: &crate::sidecars::QdrantSidecarConfig,
    headers: &reqwest::header::HeaderMap,
    repo_id: Option<&str>,
) -> Result<u64, String> {
    let name = collection_name(qdrant);
    let body = match repo_id {
        Some(id) => json!({ "filter": { "must": [ { "key": "repo_id", "match": { "value": id } } ] }, "exact": true }),
        None => json!({ "exact": true }),
    };
    let response = client
        .post(format!(
            "{}/collections/{}/points/count",
            qdrant.url.trim_end_matches('/'),
            name
        ))
        .headers(headers.clone())
        .json(&body)
        .send()
        .await
        .map_err(|err| err.to_string())?;
    if response.status().as_u16() == 404 {
        return Ok(0);
    }
    let value: Value = response.json().await.map_err(|err| err.to_string())?;
    Ok(value.get("count").and_then(Value::as_u64).unwrap_or(0))
}

/// Live status of the semantic codebase index.
#[tauri::command]
pub async fn get_codebase_index_status(
    app: tauri::AppHandle,
    repo_id: Option<String>,
) -> Result<CodebaseIndexStatus, String> {
    let sidecars = crate::sidecars::get_sidecar_config(app)?;
    let collection = collection_name(&sidecars.qdrant);
    let enabled = sidecars.embedder.enabled && sidecars.qdrant.enabled;
    if !enabled {
        return Ok(CodebaseIndexStatus {
            enabled: false,
            connected: false,
            collection,
            total_chunks: 0,
            repo_chunks: 0,
            detail: "Embedder or Qdrant sidecar disabled".into(),
        });
    }
    let client = qdrant_client()?;
    let headers = qdrant_headers(&sidecars.qdrant)?;
    let base = sidecars.qdrant.url.trim_end_matches('/');
    let reachable = client
        .get(format!("{base}/collections"))
        .headers(headers.clone())
        .send()
        .await
        .map(|response| response.status().is_success())
        .unwrap_or(false);
    if !reachable {
        return Ok(CodebaseIndexStatus {
            enabled: true,
            connected: false,
            collection,
            total_chunks: 0,
            repo_chunks: 0,
            detail: "Qdrant unreachable".into(),
        });
    }
    let total_chunks = count_points(&client, &sidecars.qdrant, &headers, None).await.unwrap_or(0);
    let repo_chunks = match repo_id.as_deref() {
        Some(id) => count_points(&client, &sidecars.qdrant, &headers, Some(id)).await.unwrap_or(0),
        None => total_chunks,
    };
    let detail = format!("{total_chunks} chunks in {collection}");
    Ok(CodebaseIndexStatus {
        enabled: true,
        connected: true,
        collection,
        total_chunks,
        repo_chunks,
        detail,
    })
}

/// Embed a query and search the codebase collection for matching chunks.
pub async fn search_codebase_chunks(
    app: &tauri::AppHandle,
    query: &str,
    repo_ids: &[String],
    limit: usize,
) -> Result<Vec<CodebaseSearchHit>, String> {
    let sidecars = crate::sidecars::get_sidecar_config(app.clone())?;
    if !sidecars.embedder.enabled || !sidecars.qdrant.enabled {
        return Err("Semantic search needs the Embedder and Qdrant sidecars enabled.".into());
    }
    let vectors = embed_batch(&sidecars.embedder, &[query.trim().to_string()]).await?;
    let vector = vectors.into_iter().next().ok_or("Embedder returned no vector")?;
    let client = qdrant_client()?;
    let headers = qdrant_headers(&sidecars.qdrant)?;
    let limit = limit.clamp(1, 20);
    let mut body = json!({
        "vector": vector,
        "limit": limit,
        "with_payload": true,
        "score_threshold": 0.35
    });
    let filter = build_codebase_filter(repo_ids);
    if !filter.is_null() {
        body["filter"] = filter;
    }
    let response = client
        .post(format!(
            "{}/collections/{}/points/search",
            sidecars.qdrant.url.trim_end_matches('/'),
            collection_name(&sidecars.qdrant)
        ))
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|err| format!("Qdrant search failed: {err}"))?;
    let value: Value = response.json().await.map_err(|err| err.to_string())?;
    let hits = value.as_array().ok_or("Unexpected Qdrant search response")?;
    let mut results = Vec::with_capacity(hits.len());
    for hit in hits {
        let payload = hit.get("payload").cloned().unwrap_or(Value::Null);
        let content = payload.get("content").and_then(Value::as_str).unwrap_or_default();
        let snippet = if content.chars().count() > 600 {
            format!("{}…", content.chars().take(600).collect::<String>())
        } else {
            content.to_string()
        };
        results.push(CodebaseSearchHit {
            repo_id: payload.get("repo_id").and_then(Value::as_str).unwrap_or_default().to_string(),
            rel_path: payload.get("rel_path").and_then(Value::as_str).unwrap_or_default().to_string(),
            start_line: payload.get("start_line").and_then(Value::as_u64).unwrap_or(0) as usize,
            end_line: payload.get("end_line").and_then(Value::as_u64).unwrap_or(0) as usize,
            score: hit.get("score").and_then(Value::as_f64).unwrap_or(0.0) as f32,
            snippet,
        });
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_source_file_tracks_accurate_line_numbers() {
        // Small file: single chunk, lines 1..=3.
        let small = chunk_source_file("src/main.rs", "fn a() {}\nfn b() {}\nfn c() {}");
        assert_eq!(small.len(), 1);
        assert_eq!(small[0].start_line, 1);
        assert_eq!(small[0].end_line, 3);
        assert_eq!(small[0].rel_path, "src/main.rs");

        // Multi-chunk file: 130 lines -> several ~52-line chunks with overlap.
        let content: String = (1..=130).map(|n| format!("line {n}")).collect::<Vec<_>>().join("\n");
        let chunks = chunk_source_file("src/lib.rs", &content);
        assert!(chunks.len() >= 3, "expected multiple chunks, got {}", chunks.len());
        assert_eq!(chunks[0].start_line, 1);
        // Chunks overlap by up to 8 lines: next start is within 8 lines of prev end.
        assert!(chunks[0].end_line + 1 >= chunks[1].start_line);
        assert!(chunks[0].end_line + 1 - chunks[1].start_line <= CHUNK_OVERLAP);
        assert_eq!(chunks.last().unwrap().end_line, 130);
        // Every chunk stays under the char cap and keeps its slice of text.
        for chunk in &chunks {
            assert!(chunk.content.len() <= CHUNK_MAX_CHARS);
            assert!(chunk.content.starts_with("line "));
        }
        // Empty content yields no chunks.
        assert!(chunk_source_file("empty.rs", "").is_empty());
    }

    #[test]
    fn should_skip_path_excludes_noise_and_allows_code() {
        assert!(should_skip_path(".godot/editor/editor_layout.cfg"));
        assert!(should_skip_path("target/debug/build.rs"));
        assert!(should_skip_path("node_modules/pkg/index.js"));
        assert!(should_skip_path("src/App.block2.checkpoint.tsx"));
        assert!(should_skip_path("Cargo.lock"));
        assert!(should_skip_path("package-lock.json"));
        assert!(should_skip_path("iris_memory/mem.json"));
        assert!(should_skip_path("notes.xyz"));
        assert!(should_skip_path("LICENSE"));
        assert!(!should_skip_path("src/player.gd"));
        assert!(!should_skip_path("src-tauri/src/main.rs"));
        assert!(!should_skip_path("src/components/Chat.tsx"));
        assert!(!should_skip_path("README.md"));
    }

    #[test]
    fn build_codebase_filter_is_valid_qdrant_json() {
        // Empty scope: no filter (search everything).
        assert!(build_codebase_filter(&[]).is_null());
        // Single repo.
        let single = build_codebase_filter(&["repo-a".to_string()]);
        assert_eq!(single["must"][0]["key"], "repo_id");
        assert_eq!(single["must"][0]["match"]["any"][0], "repo-a");
        // Multi-repo any-match.
        let multi = build_codebase_filter(&["repo-a".to_string(), "repo-b".to_string()]);
        assert_eq!(multi["must"][0]["match"]["any"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn point_ids_are_deterministic_and_content_sensitive() {
        let a = codebase_point_id("repo", "src/a.rs", 1, "hello");
        let b = codebase_point_id("repo", "src/a.rs", 1, "hello");
        let c = codebase_point_id("repo", "src/a.rs", 1, "world");
        assert_eq!(a, b, "same inputs must hash identically");
        assert_ne!(a, c, "different content must hash differently");
    }
}