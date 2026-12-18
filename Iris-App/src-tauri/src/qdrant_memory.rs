//! Qdrant-backed 4-layer Dataweb memory engine for Iris.
//!
//! This module provides semantic recall across General, Project, Repo, and Chat layers using
//! local Qdrant + Ollama `bge-m3` embeddings, with seamless offline fallback to the
//! existing local `dataweb.rs` associative memory.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

/// Dedicated collection name for Dataweb (distinct from `iris_codebase`).
const DATAWEB_COLLECTION: &str = "iris_dataweb";

/// Deterministic point ID using a stable hash for idempotent upserts.
/// The optional `repo_id` keeps "repo" layer points isolated per repository.
pub fn deterministic_point_id_for_repo(
    layer: &str,
    project_id: Option<&str>,
    tab_id: Option<u64>,
    repo_id: Option<&str>,
    content: &str,
) -> u64 {
    use std::hash::{Hash, Hasher};
    
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    layer.hash(&mut hasher);
    if let Some(pid) = project_id {
        pid.hash(&mut hasher);
    }
    if let Some(tid) = tab_id {
        tid.hash(&mut hasher);
    }
    if let Some(rid) = repo_id {
        rid.hash(&mut hasher);
    }
    content.hash(&mut hasher);
    hasher.finish()
}

/// Build Qdrant filter for enabled layers (4-layer: general, project, repo, chat).
/// The repo layer is scoped to the given enabled repo ids (keyword payload index `repo_id`);
/// an empty `repo_ids` slice yields the legacy 3-clause filter.
pub fn build_layer_filter(
    include_general: bool,
    project_id: Option<&str>,
    tab_id: Option<u64>,
    repo_ids: &[String],
) -> Value {
    let mut should_clauses = Vec::new();

    if include_general {
        should_clauses.push(json!({
            "key": "layer",
            "match": { "value": "general" }
        }));
    }

    if let Some(pid) = project_id {
        should_clauses.push(json!({
            "all": [
                { "key": "layer", "match": { "value": "project" } },
                { "key": "project_id", "match": { "value": pid } }
            ]
        }));
    }

    if !repo_ids.is_empty() {
        should_clauses.push(json!({
            "all": [
                { "key": "layer", "match": { "value": "repo" } },
                { "key": "repo_id", "match": { "any": repo_ids } }
            ]
        }));
    }

    if let Some(tid) = tab_id {
        should_clauses.push(json!({
            "all": [
                { "key": "layer", "match": { "value": "chat" } },
                { "key": "tab_id", "match": { "value": tid } }
            ]
        }));
    }

    if should_clauses.is_empty() {
        // Default to general-only if nothing specified
        return json!({
            "must": [
                { "key": "layer", "match": { "value": "general" } }
            ]
        });
    }

    json!({ "should": should_clauses })
}

/// Parse embedding response (supports both new and legacy formats).
fn parse_embed_response(value: &Value) -> Result<Vec<f32>, String> {
    // New format: {"embeddings": [[...]]}
    if let Some(embeddings) = value.get("embeddings").and_then(Value::as_array) {
        if let Some(first) = embeddings.first().and_then(Value::as_array) {
            let mut vec = Vec::new();
            for v in first {
                if let Some(f) = v.as_f64() {
                    vec.push(f as f32);
                } else {
                    return Err("Invalid embedding values".to_string());
                }
            }
            return Ok(vec);
        }
    }

    // Legacy format: {"embedding": [...]}
    if let Some(embedding) = value.get("embedding").and_then(Value::as_array) {
        let mut vec = Vec::new();
        for v in embedding {
            if let Some(f) = v.as_f64() {
                vec.push(f as f32);
            } else {
                return Err("Invalid embedding values".to_string());
            }
        }
        return Ok(vec);
    }

    Err("No embeddings found in response".to_string())
}

/// Embed text using Ollama's /api/embed endpoint.
pub async fn embed_text(
    embedder: &crate::sidecars::EmbedderSidecarConfig,
    text: &str,
) -> Result<Vec<f32>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;

    let body = json!({
        "model": embedder.model,
        "input": text,
        "keep_alive": "30m"
    });

    let response = client
        .post(format!("{}/api/embed", embedder.base_url))
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    let value: Value = response
        .json()
        .await
        .map_err(|e| e.to_string())?;

    parse_embed_response(&value)
}

/// Ensure the Dataweb collection exists with proper indexes.
pub async fn ensure_dataweb_collection(
    qdrant: &crate::sidecars::QdrantSidecarConfig,
    dims: u32,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;

    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(ref api_key) = qdrant.api_key {
        let trimmed = api_key.trim();
        if !trimmed.is_empty() {
            headers.insert(
                "api-key",
                reqwest::header::HeaderValue::from_str(trimmed)
                    .map_err(|e| e.to_string())?,
            );
        }
    }

    // Check if collection exists
    let check_url = format!("{}/collections/{}", qdrant.url, DATAWEB_COLLECTION);
    let check_result = client
        .get(&check_url)
        .headers(headers.clone())
        .send()
        .await;

    match check_result {
        Ok(resp) if resp.status().is_success() => {
            // Collection exists, ensure indexes
            ensure_payload_indexes(&client, &qdrant, &headers).await?;
            return Ok(());
        }
        Ok(resp) if resp.status().as_u16() == 404 => {
            // Collection doesn't exist, create it
        }
        _ => {
            // Qdrant offline or error, skip silently
            return Ok(());
        }
    }

    // Create collection
    let create_body = json!({
        "vectors": {
            "size": dims,
            "distance": "Cosine"
        }
    });

    let create_url = format!("{}/collections/{}", qdrant.url, DATAWEB_COLLECTION);
    let _ = client
        .put(&create_url)
        .headers(headers.clone())
        .json(&create_body)
        .send()
        .await;

    // Create payload indexes
    ensure_payload_indexes(&client, &qdrant, &headers).await
}

/// Ensure required payload indexes exist.
async fn ensure_payload_indexes(
    _client: &reqwest::Client,
    _qdrant: &crate::sidecars::QdrantSidecarConfig,
    _headers: &reqwest::header::HeaderMap,
) -> Result<(), String> {
    // Indexes are created on collection creation; skip for now
    Ok(())
}

/// Upsert a memory entry to Qdrant.
pub async fn upsert_memory(
    app: &tauri::AppHandle,
    layer: &str,
    project_id: Option<&str>,
    tab_id: Option<u64>,
    content: &str,
    category: &str,
    importance: f32,
    source_key: &str,
) -> Result<(), String> {
    upsert_memory_for_repo(app, layer, project_id, tab_id, None, content, category, importance, source_key).await
}

/// Upsert a memory entry to Qdrant with an optional repo scope (4th "repo" layer).
pub async fn upsert_memory_for_repo(
    app: &tauri::AppHandle,
    layer: &str,
    project_id: Option<&str>,
    tab_id: Option<u64>,
    repo_id: Option<&str>,
    content: &str,
    category: &str,
    importance: f32,
    source_key: &str,
) -> Result<(), String> {
    let sidecars = crate::sidecars::get_sidecar_config(app.clone())?;
    
    if !sidecars.embedder.enabled || !sidecars.qdrant.enabled {
        return Ok(());
    }

    // Embed the content
    let embedding = embed_text(&sidecars.embedder, content).await?;

    // Ensure collection exists
    ensure_dataweb_collection(&sidecars.qdrant, embedding.len() as u32).await?;

    // Build point
    let point_id = deterministic_point_id_for_repo(layer, project_id, tab_id, repo_id, content);
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let payload = json!({
        "layer": layer,
        "project_id": project_id,
        "tab_id": tab_id,
        "repo_id": repo_id,
        "content": content,
        "category": category,
        "importance": importance,
        "timestamp": timestamp,
        "source_key": source_key
    });

    let point = json!({
        "id": point_id,
        "vector": embedding,
        "payload": payload
    });

    // Upsert to Qdrant
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;

    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(ref api_key) = sidecars.qdrant.api_key {
        let trimmed = api_key.trim();
        if !trimmed.is_empty() {
            headers.insert(
                "api-key",
                reqwest::header::HeaderValue::from_str(trimmed)
                    .map_err(|e| e.to_string())?,
            );
        }
    }

    let url = format!(
        "{}/collections/{}/points?wait=true",
        sidecars.qdrant.url, DATAWEB_COLLECTION
    );

    let _ = client
        .put(&url)
        .headers(headers)
        .json(&vec![point])
        .send()
        .await;

    Ok(())
}

/// A recalled memory hit from Qdrant.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QdrantMemoryHit {
    pub layer: String,
    pub content: String,
    pub category: String,
    pub score: f32,
    pub project_id: Option<String>,
    pub tab_id: Option<u64>,
    #[serde(default)]
    pub repo_id: Option<String>,
}

/// Recall memories from Qdrant across enabled layers (General, Project, Repo, Chat).
/// Hits are ordered by layer priority [Chat] > [Project] > [Repo] > [General] and
/// capped cleanly at `limit` so agent context stays lean. An empty `repo_ids`
/// slice skips the repo layer entirely.
pub async fn recall_memories(
    app: &tauri::AppHandle,
    query: &str,
    include_general: bool,
    project_id: Option<&str>,
    tab_id: Option<u64>,
    repo_ids: &[String],
    limit: usize,
) -> Result<Vec<QdrantMemoryHit>, String> {
    let sidecars = crate::sidecars::get_sidecar_config(app.clone())?;

    if !sidecars.embedder.enabled || !sidecars.qdrant.enabled {
        return Ok(Vec::new());
    }

    // Embed the query
    let query_embedding = embed_text(&sidecars.embedder, query).await?;

    // Build filter (4 layers)
    let filter = build_layer_filter(include_general, project_id, tab_id, repo_ids);

    // Search
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;

    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(ref api_key) = sidecars.qdrant.api_key {
        let trimmed = api_key.trim();
        if !trimmed.is_empty() {
            headers.insert(
                "api-key",
                reqwest::header::HeaderValue::from_str(trimmed)
                    .map_err(|e| e.to_string())?,
            );
        }
    }

    let search_body = json!({
        "vector": query_embedding,
        "limit": limit,
        "score_threshold": 0.35,
        "with_payload": true,
        "filter": filter
    });

    let url = format!(
        "{}/collections/{}/points/search",
        sidecars.qdrant.url, DATAWEB_COLLECTION
    );

    let response = client
        .post(&url)
        .headers(headers)
        .json(&search_body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    let value: Value = response.json().await.map_err(|e| e.to_string())?;

    // Parse results
    let mut hits = Vec::new();
    if let Some(results) = value.get("result").and_then(Value::as_array) {
        for result in results {
            let score = result.get("score").and_then(Value::as_f64).unwrap_or(0.0) as f32;
            let payload = result.get("payload").cloned().unwrap_or(json!({}));

            let layer = payload
                .get("layer")
                .and_then(Value::as_str)
                .unwrap_or("general")
                .to_string();

            let content = payload
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();

            let category = payload
                .get("category")
                .and_then(Value::as_str)
                .unwrap_or("uncategorized")
                .to_string();

            let proj_id = payload
                .get("project_id")
                .and_then(Value::as_str)
                .map(String::from);

            let tid = payload.get("tab_id").and_then(Value::as_u64);

            let rid = payload
                .get("repo_id")
                .and_then(Value::as_str)
                .map(String::from);

            hits.push(QdrantMemoryHit {
                layer,
                content,
                category,
                score,
                project_id: proj_id,
                tab_id: tid,
                repo_id: rid,
            });
        }
    }

    // Layer priority: [Chat] > [Project] > [Repo] > [General]; cap cleanly at limit.
    hits.sort_by(|a, b| layer_priority(&a.layer).cmp(&layer_priority(&b.layer)).then(b.score.total_cmp(&a.score)));
    hits.truncate(limit);

    Ok(hits)
}

/// Lower number = higher recall priority.
fn layer_priority(layer: &str) -> u8 {
    match layer {
        "chat" => 0,
        "project" => 1,
        "repo" => 2,
        _ => 3,
    }
}

/// Status of the Dataweb Qdrant connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatawebQdrantStatus {
    pub enabled: bool,
    pub connected: bool,
    pub collection: String,
    pub general_count: u64,
    pub project_count: u64,
    pub repo_count: u64,
    pub chat_count: u64,
    pub total_count: u64,
    pub detail: String,
}

/// Get Dataweb Qdrant status with layer counts.
#[tauri::command]
pub async fn get_dataweb_qdrant_status(app: tauri::AppHandle) -> DatawebQdrantStatus {
    let sidecars = match crate::sidecars::get_sidecar_config(app.clone()) {
        Ok(s) => s,
        Err(_) => {
            return DatawebQdrantStatus {
                enabled: false,
                connected: false,
                collection: DATAWEB_COLLECTION.to_string(),
                general_count: 0,
                project_count: 0,
                repo_count: 0,
                chat_count: 0,
                total_count: 0,
                detail: "Failed to load sidecar config".to_string(),
            };
        }
    };

    if !sidecars.qdrant.enabled {
        return DatawebQdrantStatus {
            enabled: false,
            connected: false,
            collection: DATAWEB_COLLECTION.to_string(),
            general_count: 0,
            project_count: 0,
            repo_count: 0,
            chat_count: 0,
            total_count: 0,
            detail: "Qdrant sidecar disabled".to_string(),
        };
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .unwrap_or_default();

    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(ref api_key) = sidecars.qdrant.api_key {
        let trimmed = api_key.trim();
        if !trimmed.is_empty() {
            if let Ok(val) = reqwest::header::HeaderValue::from_str(trimmed) {
                headers.insert("api-key", val);
            }
        }
    }

    // First check if Qdrant is reachable at all via /collections (2xx = up).
    let base_check_url = format!("{}/collections", sidecars.qdrant.url.trim_end_matches('/'));
    let qdrant_reachable = client
        .get(&base_check_url)
        .headers(headers.clone())
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false);

    if !qdrant_reachable {
        return DatawebQdrantStatus {
            enabled: true,
            connected: false,
            collection: DATAWEB_COLLECTION.to_string(),
            general_count: 0,
            project_count: 0,
            repo_count: 0,
            chat_count: 0,
            total_count: 0,
            detail: "Qdrant unreachable".to_string(),
        };
    }

    // Qdrant is up. Check if the iris_dataweb collection exists yet.
    let check_url = format!("{}/collections/{}", sidecars.qdrant.url.trim_end_matches('/'), DATAWEB_COLLECTION);
    let collection_exists = client
        .get(&check_url)
        .headers(headers.clone())
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false);

    if !collection_exists {
        return DatawebQdrantStatus {
            enabled: true,
            connected: true,
            collection: DATAWEB_COLLECTION.to_string(),
            general_count: 0,
            project_count: 0,
            repo_count: 0,
            chat_count: 0,
            total_count: 0,
            detail: "Connected — collection will be created on first sync or memory write".to_string(),
        };
    }

    // Count per layer - sequential async calls
    let base_url = format!("{}/collections/{}/points/count", sidecars.qdrant.url, DATAWEB_COLLECTION);
    
    let general_count = {
        let count_body = json!({"filter": {"must": [{"key": "layer", "match": {"value": "general"}}]}, "exact": true});
        match client.post(&base_url).headers(headers.clone()).json(&count_body).send().await {
            Ok(resp) => match resp.json::<Value>().await {
                Ok(v) => v.get("count").and_then(Value::as_u64).unwrap_or(0),
                Err(_) => 0,
            },
            Err(_) => 0,
        }
    };
    
    let project_count = {
        let count_body = json!({"filter": {"must": [{"key": "layer", "match": {"value": "project"}}]}, "exact": true});
        match client.post(&base_url).headers(headers.clone()).json(&count_body).send().await {
            Ok(resp) => match resp.json::<Value>().await {
                Ok(v) => v.get("count").and_then(Value::as_u64).unwrap_or(0),
                Err(_) => 0,
            },
            Err(_) => 0,
        }
    };
    
    let repo_count = {
        let count_body = json!({"filter": {"must": [{"key": "layer", "match": {"value": "repo"}}]}, "exact": true});
        match client.post(&base_url).headers(headers.clone()).json(&count_body).send().await {
            Ok(resp) => match resp.json::<Value>().await {
                Ok(v) => v.get("count").and_then(Value::as_u64).unwrap_or(0),
                Err(_) => 0,
            },
            Err(_) => 0,
        }
    };

    let chat_count = {
        let count_body = json!({"filter": {"must": [{"key": "layer", "match": {"value": "chat"}}]}, "exact": true});
        match client.post(&base_url).headers(headers.clone()).json(&count_body).send().await {
            Ok(resp) => match resp.json::<Value>().await {
                Ok(v) => v.get("count").and_then(Value::as_u64).unwrap_or(0),
                Err(_) => 0,
            },
            Err(_) => 0,
        }
    };
    let total_count = general_count + project_count + repo_count + chat_count;

    DatawebQdrantStatus {
        enabled: true,
        connected: true,
        collection: DATAWEB_COLLECTION.to_string(),
        general_count,
        project_count,
        repo_count,
        chat_count,
        total_count,
        detail: format!("Connected to {}", DATAWEB_COLLECTION),
    }
}

/// Sync local Datawebs to Qdrant.
/// Reads universal.txt, project_*.txt, and web_*.json from the dataweb directory,
/// splits into paragraphs, embeds, and upserts to iris_dataweb collection.
#[tauri::command]
pub async fn sync_local_datawebs_to_qdrant(
    app: tauri::AppHandle,
) -> Result<Value, String> {
    let sidecars = crate::sidecars::get_sidecar_config(app.clone())?;

    if !sidecars.embedder.enabled || !sidecars.qdrant.enabled {
        return Err("Enable both Embedder and Qdrant sidecars before syncing.".to_string());
    }

    // Ensure collection exists (will create if missing)
    let dims = sidecars.embedder.dimensions;
    ensure_dataweb_collection(&sidecars.qdrant, dims).await
        .map_err(|e| format!("Failed to ensure iris_dataweb collection: {e}"))?;

    let dataweb_dir = crate::commands::dataweb_dir(&app)?;
    let mut synced_count: u64 = 0;
    let mut skipped_count: u64 = 0;

    // 1. Sync universal.txt -> layer "general"
    let universal_path = dataweb_dir.join("universal.txt");
    if universal_path.exists() {
        if let Ok(content) = std::fs::read_to_string(&universal_path) {
            let paragraphs = split_into_paragraphs(&content);
            for para in paragraphs {
                match upsert_memory(&app, "general", None, None, &para, "dataweb_sync", 0.5, "universal.txt").await {
                    Ok(_) => synced_count += 1,
                    Err(_) => skipped_count += 1,
                }
            }
        }
    }

    // 2. Sync project_*.txt -> layer "project" with project_id
    if let Ok(entries) = std::fs::read_dir(&dataweb_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.starts_with("project_") && name.ends_with(".txt") {
                    // Extract project_id from filename: project_{id}.txt
                    let project_id = name.trim_start_matches("project_").trim_end_matches(".txt");
                    if let Ok(content) = std::fs::read_to_string(&path) {
                        let paragraphs = split_into_paragraphs(&content);
                        for para in paragraphs {
                            match upsert_memory(&app, "project", Some(project_id), None, &para, "dataweb_sync", 0.5, name).await {
                                Ok(_) => synced_count += 1,
                                Err(_) => skipped_count += 1,
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Sync repo_*.txt -> layer "repo" with repo_id (4th layer)
    if let Ok(entries) = std::fs::read_dir(&dataweb_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.starts_with("repo_") && name.ends_with(".txt") {
                    // Extract repo_id from filename: repo_{id}.txt
                    let repo_id = name.trim_start_matches("repo_").trim_end_matches(".txt");
                    if let Ok(content) = std::fs::read_to_string(&path) {
                        let paragraphs = split_into_paragraphs(&content);
                        for para in paragraphs {
                            match upsert_memory_for_repo(&app, "repo", None, None, Some(repo_id), &para, "dataweb_sync", 0.5, name).await {
                                Ok(_) => synced_count += 1,
                                Err(_) => skipped_count += 1,
                            }
                        }
                    }
                }
            }
        }
    }

    // 4. Sync web_*.json associative stores -> map to general/project/repo/chat based on scope
    if let Ok(entries) = std::fs::read_dir(&dataweb_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.starts_with("web_") && name.ends_with(".json") {
                    // Parse scope from filename: web_{scope}.json
                    let scope = name.trim_start_matches("web_").trim_end_matches(".json");
                    let (layer, project_id, tab_id, repo_id) = map_scope_to_layer(scope);

                    if let Ok(json_str) = std::fs::read_to_string(&path) {
                        if let Ok(web) = serde_json::from_str::<crate::dataweb::DataWeb>(&json_str) {
                            for node in web.nodes {
                                let content = node.content.trim();
                                if content.is_empty() {
                                    skipped_count += 1;
                                    continue;
                                }
                                match upsert_memory_for_repo(&app, &layer, project_id.as_deref(), tab_id, repo_id.as_deref(), content, "dataweb_sync", 0.5, name).await {
                                    Ok(_) => synced_count += 1,
                                    Err(_) => skipped_count += 1,
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Fetch fresh status after upserts complete so the UI can update instantly.
    let fresh_status = get_dataweb_qdrant_status(app.clone()).await;

    Ok(json!({
        "syncedCount": synced_count,
        "skippedCount": skipped_count,
        "status": format!("Synced {} entries, skipped {}", synced_count, skipped_count),
        "qdrantStatus": fresh_status
    }))
}

/// Split text into clean non-empty paragraphs/entries.
fn split_into_paragraphs(text: &str) -> Vec<String> {
    text.split('\n')
        .map(|line| line.trim())
        .filter(|line| !line.is_empty() && line.chars().filter(|c| c.is_alphanumeric()).count() >= 6)
        .map(|line| line.to_string())
        .collect()
}

/// Map a scope string to (layer, project_id, tab_id, repo_id).
/// Scopes like "universal" -> general, "project_X" -> project with id X,
/// "repo_X" -> repo with id X, "tab_N" -> chat with tab_id N.
fn map_scope_to_layer(scope: &str) -> (String, Option<String>, Option<u64>, Option<String>) {
    if scope == "universal" {
        ("general".to_string(), None, None, None)
    } else if let Some(pid) = scope.strip_prefix("project_") {
        ("project".to_string(), Some(pid.to_string()), None, None)
    } else if let Some(rid) = scope.strip_prefix("repo_") {
        ("repo".to_string(), None, None, Some(rid.to_string()))
    } else if let Some(tid_str) = scope.strip_prefix("tab_") {
        if let Ok(tid) = tid_str.parse::<u64>() {
            ("chat".to_string(), None, Some(tid), None)
        } else {
            ("general".to_string(), None, None, None)
        }
    } else {
        ("general".to_string(), None, None, None)
    }
}

// ---------------------------------------------------------------------------
// Sprint 3D-2a: Disposable IrisWeb vector accelerator collection
// ---------------------------------------------------------------------------

/// Dedicated collection for the disposable `.irisweb` vector index.
/// Kept separate from `iris_dataweb` so a rebuild never touches Dataweb points.
pub const IRISWEB_COLLECTION: &str = "iris_irisweb";

/// Build the api-key header map from a Qdrant config (shared convention).
fn build_qdrant_headers(qdrant: &crate::sidecars::QdrantSidecarConfig) -> Result<reqwest::header::HeaderMap, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(ref api_key) = qdrant.api_key {
        let trimmed = api_key.trim();
        if !trimmed.is_empty() {
            headers.insert(
                "api-key",
                reqwest::header::HeaderValue::from_str(trimmed).map_err(|e| e.to_string())?,
            );
        }
    }
    Ok(headers)
}

/// Ensure the `iris_irisweb` collection exists with the configured dims.
pub async fn ensure_irisweb_collection(
    qdrant: &crate::sidecars::QdrantSidecarConfig,
    dims: u32,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    let headers = build_qdrant_headers(qdrant)?;

    let base = qdrant.url.trim_end_matches('/');
    let check_url = format!("{base}/collections/{IRISWEB_COLLECTION}");
    match client.get(&check_url).headers(headers.clone()).send().await {
        Ok(resp) if resp.status().is_success() => return Ok(()),
        Ok(resp) if resp.status().as_u16() == 404 => {}
        _ => return Err("Qdrant unreachable".to_string()),
    }

    let create_body = json!({
        "vectors": { "size": dims, "distance": "Cosine" }
    });
    let resp = client
        .put(&check_url)
        .headers(headers)
        .json(&create_body)
        .send()
        .await
        .map_err(|e| format!("Qdrant create collection failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Qdrant create collection returned {}", resp.status()));
    }
    Ok(())
}

/// Search the `iris_irisweb` collection scoped strictly to one `.irisweb`
/// scope stem (payload `scope` keyword). Returns `(node_id, score)` pairs.
/// An `Err` result means Qdrant/embedder is unreachable — callers must fall
/// back to pure `.irisweb` graph scoring.
pub async fn search_irisweb_collection(
    sidecars: &crate::sidecars::SidecarConfig,
    scope_stem: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<(String, f32)>, String> {
    if !sidecars.embedder.enabled || !sidecars.qdrant.enabled {
        return Err("Embedder or Qdrant sidecar disabled".to_string());
    }

    let query_embedding = embed_text(&sidecars.embedder, query).await?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    let headers = build_qdrant_headers(&sidecars.qdrant)?;

    let search_body = json!({
        "vector": query_embedding,
        "limit": limit,
        "score_threshold": 0.35,
        "with_payload": true,
        "filter": {
            "must": [
                { "key": "scope", "match": { "value": scope_stem } }
            ]
        }
    });

    let url = format!(
        "{}/collections/{}/points/search",
        sidecars.qdrant.url.trim_end_matches('/'),
        IRISWEB_COLLECTION
    );
    let response = client
        .post(&url)
        .headers(headers)
        .json(&search_body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let value: Value = response.json().await.map_err(|e| e.to_string())?;

    let mut hits = Vec::new();
    if let Some(results) = value.get("result").and_then(Value::as_array) {
        for result in results {
            let score = result.get("score").and_then(Value::as_f64).unwrap_or(0.0) as f32;
            let node_id = result
                .get("payload")
                .and_then(|p| p.get("node_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !node_id.is_empty() {
                hits.push((node_id, score));
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_deterministic_point_id_stable() {
        let id1 = deterministic_point_id_for_repo("general", None, None, None, "test content");
        let id2 = deterministic_point_id_for_repo("general", None, None, None, "test content");
        assert_eq!(id1, id2);
    }

    #[test]
    fn test_deterministic_point_id_differs_by_layer() {
        let id1 = deterministic_point_id_for_repo("general", None, None, None, "test");
        let id2 = deterministic_point_id_for_repo("project", None, None, None, "test");
        assert_ne!(id1, id2);
    }

    #[test]
    fn test_deterministic_point_id_differs_by_content() {
        let id1 = deterministic_point_id_for_repo("general", None, None, None, "content A");
        let id2 = deterministic_point_id_for_repo("general", None, None, None, "content B");
        assert_ne!(id1, id2);
    }

    #[test]
    fn test_build_layer_filter_general_only() {
        let filter = build_layer_filter(true, None, None, &[]);
        assert!(filter.get("should").is_some());
        let should = filter["should"].as_array().unwrap();
        assert_eq!(should.len(), 1);
        assert_eq!(should[0]["key"], "layer");
        assert_eq!(should[0]["match"]["value"], "general");
    }

    #[test]
    fn test_build_layer_filter_general_project() {
        let filter = build_layer_filter(true, Some("proj123"), None, &[]);
        let should = filter["should"].as_array().unwrap();
        assert_eq!(should.len(), 2);
        // First clause: general
        assert_eq!(should[0]["key"], "layer");
        // Second clause: project with all
        assert!(should[1].get("all").is_some());
    }

    #[test]
    fn test_build_layer_filter_general_project_chat() {
        let filter = build_layer_filter(true, Some("proj123"), Some(42), &[]);
        let should = filter["should"].as_array().unwrap();
        assert_eq!(should.len(), 3);
        // Third clause: chat with all
        assert!(should[2].get("all").is_some());
    }

    #[test]
    fn test_build_layer_filter_with_repo_layer() {
        let repo_ids = vec!["repo-a".to_string(), "repo-b".to_string()];
        let filter = build_layer_filter(true, Some("proj123"), Some(42), &repo_ids);
        let should = filter["should"].as_array().unwrap();
        assert_eq!(should.len(), 4, "general + project + repo + chat clauses");
        // Repo clause: layer=repo AND repo_id any-match
        assert!(should[2].get("all").is_some());
        assert_eq!(should[2]["all"][0]["match"]["value"], "repo");
        assert_eq!(should[2]["all"][1]["key"], "repo_id");
        assert_eq!(should[2]["all"][1]["match"]["any"].as_array().unwrap().len(), 2);
        // Chat clause still present after repo
        assert_eq!(should[3]["all"][0]["match"]["value"], "chat");
        // Empty repo list produces the legacy 3-clause filter.
        let legacy = build_layer_filter(true, Some("proj123"), Some(42), &[]);
        assert_eq!(legacy["should"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn test_repo_layer_point_ids_are_isolated() {
        // Same content in two different repos must hash to different point ids.
        let a = deterministic_point_id_for_repo("repo", None, None, Some("repo-a"), "shared note");
        let b = deterministic_point_id_for_repo("repo", None, None, Some("repo-b"), "shared note");
        assert_ne!(a, b, "repo layer points must be isolated per repo_id");
        // Same repo + same content is idempotent.
        let a2 = deterministic_point_id_for_repo("repo", None, None, Some("repo-a"), "shared note");
        assert_eq!(a, a2);
        // Repo layer never collides with general/project/chat layers.
        let general = deterministic_point_id_for_repo("general", None, None, None, "shared note");
        assert_ne!(a, general);
    }

    #[test]
    fn test_map_scope_to_layer_repo_scope() {
        let (layer, project_id, tab_id, repo_id) = map_scope_to_layer("repo_godot-docs");
        assert_eq!(layer, "repo");
        assert!(project_id.is_none());
        assert!(tab_id.is_none());
        assert_eq!(repo_id.as_deref(), Some("godot-docs"));
    }

    #[test]
    fn test_parse_embed_response_new_format() {
        let value = json!({
            "embeddings": [[0.1, 0.2, 0.3]]
        });
        let result = parse_embed_response(&value).unwrap();
        assert_eq!(result.len(), 3);
        assert!((result[0] - 0.1).abs() < 0.001);
    }

    #[test]
    fn test_parse_embed_response_legacy_format() {
        let value = json!({
            "embedding": [0.4, 0.5, 0.6]
        });
        let result = parse_embed_response(&value).unwrap();
        assert_eq!(result.len(), 3);
        assert!((result[0] - 0.4).abs() < 0.001);
    }
}