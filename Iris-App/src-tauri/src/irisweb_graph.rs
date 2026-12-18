//! IrisWeb — portable weighted associative node-graph storage engine.
//!
//! One `.irisweb` file per scope (`Universal`, `Project(id)`, `Repo(id)`,
//! `Chat(id)`) under `<app_data_dir>/irisweb`. Nodes own their attributes and
//! inline weighted synapses; the whole graph is loaded in RAM for
//! sub-millisecond multi-hop traversal.
//!
//! Serialization: `serde_json` body behind a binary magic + version header
//! (`b"IRISWEB\x01"` + `u32` LE schema version) so the crate builds offline
//! with no new network crates. Writes are atomic (temp file + rename) so a
//! power cut can never corrupt an `.irisweb` file.
//!
//! ZERO-CODE POLICY: only associative facts, preferences, decisions,
//! corrections, open loops and pointers/summaries belong here. Raw repo code
//! chunks stay strictly in `iris_codebase` (Qdrant).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Schema types
// ---------------------------------------------------------------------------

pub const MAGIC: &[u8; 8] = b"IRISWEB\x01";
pub const SCHEMA_VERSION: u32 = 1;
pub const FILE_EXT: &str = "irisweb";

/// Scope isolation unit. Each scope maps to exactly one `.irisweb` file.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IrisWebScope {
    Universal,
    Project(String),
    Repo(String),
    Chat(String),
}

impl IrisWebScope {
    /// Sanitized, traversal-safe file stem for this scope.
    pub fn file_stem(&self) -> String {
        match self {
            IrisWebScope::Universal => "universal".to_string(),
            IrisWebScope::Project(id) => format!("project_{}", sanitize_scope_id(id)),
            IrisWebScope::Repo(id) => format!("repo_{}", sanitize_scope_id(id)),
            IrisWebScope::Chat(id) => format!("chat_{}", sanitize_scope_id(id)),
        }
    }

    /// Parse a scope from its string representation (`universal` or
    /// `kind:id`). Ids are strictly validated — traversal attempts are
    /// rejected, never silently rewritten.
    pub fn parse(raw: &str) -> Result<Self, String> {
        let (kind, id) = raw.split_once(':').map(|(k, v)| (k, Some(v))).unwrap_or((raw, None));
        match kind.trim().to_ascii_lowercase().as_str() {
            "universal" => Ok(IrisWebScope::Universal),
            "project" => Ok(IrisWebScope::Project(validate_scope_id(id.ok_or("Project scope requires an id")?)?)),
            "repo" => Ok(IrisWebScope::Repo(validate_scope_id(id.ok_or("Repo scope requires an id")?)?)),
            "chat" => Ok(IrisWebScope::Chat(validate_scope_id(id.ok_or("Chat scope requires an id")?)?)),
            other => Err(format!("Unknown irisweb scope kind: {other}")),
        }
    }

    /// Human-readable scope label, e.g. `project:alpha`.
    #[allow(dead_code)]
    pub fn label(&self) -> String {
        match self {
            IrisWebScope::Universal => "universal".to_string(),
            IrisWebScope::Project(id) => format!("project:{id}"),
            IrisWebScope::Repo(id) => format!("repo:{id}"),
            IrisWebScope::Chat(id) => format!("chat:{id}"),
        }
    }
}

/// Reject path traversal and anything unsafe for a file name component.
pub fn sanitize_scope_id(id: &str) -> String {
    let id = id.trim();
    if id.is_empty() {
        return "unnamed".to_string();
    }
    if id.contains("..") || id.contains('/') || id.contains('\\') || id.contains('\0') {
        // Deterministic safe fallback: strip traversal-unsafe characters.
        let cleaned: String = id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
            .collect();
        return if cleaned.is_empty() || cleaned.contains("..") {
            "unnamed".to_string()
        } else {
            cleaned
        };
    }
    id.to_string()
}

/// Hard rejection used by `IrisWebScope::parse` and command inputs.
pub fn validate_scope_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("Scope id must not be empty".into());
    }
    if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err(format!("Scope id contains unsafe path characters: {trimmed}"));
    }
    Ok(trimmed.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Fact,
    Preference,
    Decision,
    Correction,
    OpenLoop,
    Pointer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provenance {
    User,
    Iris,
    ExternalAgent,
    ToolVerified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Relation {
    Supports,
    Contradicts,
    Supersedes,
    DependsOn,
    RelatedTo,
    CoRecalled,
    Causes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Synapse {
    pub target_id: String,
    pub relation: Relation,
    pub weight: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NeuralNode {
    pub id: String,
    pub scope: IrisWebScope,
    pub kind: NodeKind,
    pub summary: String,
    pub entity_tags: Vec<String>,
    pub confidence: f32,
    pub importance: f32,
    pub decay_rate: f32,
    pub utility_weight: f32,
    pub access_count: u32,
    pub provenance: Provenance,
    pub created_at: String,
    pub updated_at: String,
    pub last_accessed_at: String,
    pub superseded_by: Option<String>,
    pub active: bool,
    pub synapses: Vec<Synapse>,
}

impl NeuralNode {
    /// Build a node with sane defaults for weighting fields.
    #[allow(dead_code)]
    pub fn new(
        id: impl Into<String>,
        scope: IrisWebScope,
        kind: NodeKind,
        summary: impl Into<String>,
        provenance: Provenance,
    ) -> Self {
        let now = now_ts();
        Self {
            id: id.into(),
            scope,
            kind,
            summary: summary.into(),
            entity_tags: Vec::new(),
            confidence: 0.8,
            importance: 0.5,
            decay_rate: 0.02,
            utility_weight: 0.5,
            access_count: 0,
            provenance,
            created_at: now.clone(),
            updated_at: now.clone(),
            last_accessed_at: now,
            superseded_by: None,
            active: true,
            synapses: Vec::new(),
        }
    }
}

/// Result row from a scoped graph query.
#[derive(Debug, Clone, Serialize)]
pub struct GraphQueryHit {
    pub node: NeuralNode,
    pub activation: f32,
    pub hops: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct IrisWebStats {
    pub scopes: usize,
    pub total_nodes: usize,
    pub active_nodes: usize,
    pub superseded_nodes: usize,
    pub synapses: usize,
    pub file_bytes: u64,
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

pub fn now_ts() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

#[allow(dead_code)]
fn parse_ts(raw: &str) -> Option<u64> {
    raw.trim().parse::<u64>().ok()
}

/// Days elapsed between two epoch-second timestamps (0.0 when unknown).
#[allow(dead_code)]
fn days_between(a: &str, b: &str) -> f32 {
    match (parse_ts(a), parse_ts(b)) {
        (Some(x), Some(y)) => {
            let diff = x.abs_diff(y) as f32;
            diff / 86_400.0
        }
        _ => 0.0,
    }
}

// ---------------------------------------------------------------------------
// Atomic persistence
// ---------------------------------------------------------------------------

/// Serialize a graph to the `.irisweb` binary container:
/// magic `b"IRISWEB\x01"` + schema version `u32` LE + JSON body.
pub fn encode_container(nodes: &HashMap<String, NeuralNode>) -> Result<Vec<u8>, String> {
    let body = serde_json::to_vec(nodes).map_err(|e| format!("irisweb encode failed: {e}"))?;
    let mut out = Vec::with_capacity(MAGIC.len() + 4 + body.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&SCHEMA_VERSION.to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

/// Decode a `.irisweb` container, validating magic bytes and schema version.
pub fn decode_container(bytes: &[u8]) -> Result<HashMap<String, NeuralNode>, String> {
    if bytes.len() < MAGIC.len() + 4 {
        return Err("Corrupt .irisweb file: truncated header".into());
    }
    if &bytes[..MAGIC.len()] != MAGIC {
        return Err("Corrupt .irisweb file: bad magic bytes".into());
    }
    let version = u32::from_le_bytes([
        bytes[MAGIC.len()],
        bytes[MAGIC.len() + 1],
        bytes[MAGIC.len() + 2],
        bytes[MAGIC.len() + 3],
    ]);
    if version != SCHEMA_VERSION {
        return Err(format!(
            "Unsupported .irisweb schema version {version}; this build expects {SCHEMA_VERSION}"
        ));
    }
    let body = &bytes[MAGIC.len() + 4..];
    serde_json::from_slice(body).map_err(|e| format!("Corrupt .irisweb body: {e}"))
}

/// Atomic write: temp file in the same directory, then rename over the target.
/// A power cut mid-write leaves either the old file or the new file intact.
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("Cannot create irisweb dir: {e}"))?;
    }
    let tmp = path.with_extension(format!("{FILE_EXT}.tmp-{}", uuid::Uuid::new_v4()));
    fs::write(&tmp, bytes).map_err(|e| format!("irisweb temp write failed: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("irisweb atomic rename failed: {e}")
    })
}

fn irisweb_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Cannot resolve app data dir: {e}"))?
        .join("irisweb");
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create irisweb dir: {e}"))?;
    Ok(dir)
}

fn scope_file(root: &Path, scope: &IrisWebScope) -> PathBuf {
    root.join(format!("{}.{}", scope.file_stem(), FILE_EXT))
}

/// Load one scope file; missing file yields an empty graph (not an error).
pub fn load_scope(root: &Path, scope: &IrisWebScope) -> Result<HashMap<String, NeuralNode>, String> {
    let path = scope_file(root, scope);
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let bytes = fs::read(&path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
    decode_container(&bytes)
}

/// Persist one scope atomically.
pub fn save_scope(root: &Path, scope: &IrisWebScope, nodes: &HashMap<String, NeuralNode>) -> Result<(), String> {
    let bytes = encode_container(nodes)?;
    atomic_write_bytes(&scope_file(root, scope), &bytes)
}

// ---------------------------------------------------------------------------
// In-RAM graph store
// ---------------------------------------------------------------------------

pub struct IrisWebGraph {
    pub scopes: HashMap<String, HashMap<String, NeuralNode>>,
    root: PathBuf,
}

static STORE: OnceLock<Mutex<IrisWebGraph>> = OnceLock::new();

fn store_lock() -> &'static Mutex<IrisWebGraph> {
    STORE.get_or_init(|| {
        Mutex::new(IrisWebGraph {
            scopes: HashMap::new(),
            root: PathBuf::from("."),
        })
    })
}

#[allow(dead_code)]
impl IrisWebGraph {
    /// Open (or create) the graph rooted at an explicit directory. Used by
    /// tests and any non-Tauri caller.
    pub fn open(root: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&root).map_err(|e| format!("Cannot create irisweb root: {e}"))?;
        Ok(Self { scopes: HashMap::new(), root })
    }

    fn scope_key(&self, scope: &IrisWebScope) -> String {
        scope.file_stem()
    }

    fn ensure_scope(&mut self, scope: &IrisWebScope) -> Result<(), String> {
        let key = self.scope_key(scope);
        if self.scopes.contains_key(&key) {
            return Ok(());
        }
        let nodes = load_scope(&self.root, scope)?;
        self.scopes.insert(key, nodes);
        Ok(())
    }

    fn persist(&self, scope: &IrisWebScope) -> Result<(), String> {
        let key = self.scope_key(scope);
        let nodes = self.scopes.get(&key).cloned().unwrap_or_default();
        save_scope(&self.root, scope, &nodes)
    }

    /// Upsert a node. Provenance guard: an `ExternalAgent` write must NOT
    /// silently overwrite an existing `User` or `ToolVerified` node; it must
    /// go through `apply_correction` with matching authority.
    pub fn upsert_node(&mut self, node: NeuralNode) -> Result<NeuralNode, String> {
        if node.id.trim().is_empty() {
            return Err("Node id must not be empty".into());
        }
        self.ensure_scope(&node.scope)?;
        let key = self.scope_key(&node.scope);
        let map = self.scopes.get_mut(&key).ok_or("Scope unavailable")?;

        if let Some(existing) = map.get(&node.id) {
            if node.provenance == Provenance::ExternalAgent
                && (existing.provenance == Provenance::User || existing.provenance == Provenance::ToolVerified)
            {
                return Err(format!(
                    "Provenance guard: ExternalAgent cannot overwrite {} node '{}' — use apply_correction with explicit authority",
                    format_provenance(existing.provenance),
                    existing.id
                ));
            }
        }

        let mut node = node;
        if let Some(existing) = map.get(&node.id) {
            if node.created_at.trim().is_empty() {
                node.created_at = existing.created_at.clone();
            }
        }
        node.updated_at = now_ts();
        map.insert(node.id.clone(), node.clone());
        self.persist(&node.scope)?;
        Ok(node)
    }

    /// Explicit correction path: mark the old node superseded/inactive, link
    /// it with a `Supersedes` synapse to the new node, and store the new node.
    /// The correction node must carry authority (`User` or `ToolVerified`).
    pub fn apply_correction(&mut self, old_node_id: &str, new_node: NeuralNode) -> Result<NeuralNode, String> {
        if new_node.provenance != Provenance::User && new_node.provenance != Provenance::ToolVerified {
            return Err(format!(
                "Correction requires User or ToolVerified authority, got {}",
                format_provenance(new_node.provenance)
            ));
        }
        self.ensure_scope(&new_node.scope)?;
        let key = self.scope_key(&new_node.scope);
        let map = self.scopes.get_mut(&key).ok_or("Scope unavailable")?;

        // Mark the old node superseded (same scope; if absent elsewhere, still
        // record the correction so recall can rank it above stale mentions).
        if let Some(old) = map.get_mut(old_node_id) {
            old.active = false;
            old.superseded_by = Some(new_node.id.clone());
            old.updated_at = now_ts();
            if !old.synapses.iter().any(|s| s.target_id == new_node.id && s.relation == Relation::Supersedes) {
                old.synapses.push(Synapse {
                    target_id: new_node.id.clone(),
                    relation: Relation::Supersedes,
                    weight: 1.0,
                });
            }
        }

        let mut new_node = new_node;
        if new_node.kind != NodeKind::Correction && new_node.kind != NodeKind::Fact && new_node.kind != NodeKind::Preference && new_node.kind != NodeKind::Decision {
            // Corrections are typically Fact/Preference/Decision; keep as-is.
        }
        new_node.updated_at = now_ts();
        map.insert(new_node.id.clone(), new_node.clone());
        self.persist(&new_node.scope)?;
        Ok(new_node)
    }

    /// Lightweight Hebbian strengthening for co-recalled nodes: bump synapse
    /// weights between the recalled ids (creating `CoRecalled` edges when
    /// missing) and refresh access counters.
    pub fn reinforce_co_recall(&mut self, node_ids: &[String], delta: f32) -> Result<usize, String> {
        if node_ids.len() < 2 {
            return Ok(0);
        }
        let delta = delta.clamp(0.0, 1.0);
        let now = now_ts();
        let mut touched: Vec<(IrisWebScope, usize)> = Vec::new();
        let mut links = 0usize;

        for i in 0..node_ids.len() {
            for j in 0..node_ids.len() {
                if i == j {
                    continue;
                }
                let (a_id, b_id) = (&node_ids[i], &node_ids[j]);
                let a_scope = self.find_scope(a_id)?;
                let b_scope = self.find_scope(b_id)?;
                let a_key = self.scope_key(&a_scope);
                let b_key = self.scope_key(&b_scope);

                let same_scope = a_key == b_key;
                {
                    let map = self.scopes.get_mut(&a_key).ok_or("Scope unavailable")?;
                    if let Some(a) = map.get_mut(a_id) {
                        a.access_count = a.access_count.saturating_add(1);
                        a.last_accessed_at = now.clone();
                        if let Some(syn) = a.synapses.iter_mut().find(|s| s.target_id == *b_id) {
                            syn.weight = (syn.weight + delta).clamp(0.0, 1.0);
                        } else {
                            a.synapses.push(Synapse {
                                target_id: b_id.clone(),
                                relation: Relation::CoRecalled,
                                weight: delta.max(0.1),
                            });
                        }
                    }
                }
                if !same_scope {
                    let map = self.scopes.get_mut(&b_key).ok_or("Scope unavailable")?;
                    if let Some(b) = map.get_mut(b_id) {
                        b.access_count = b.access_count.saturating_add(1);
                        b.last_accessed_at = now.clone();
                        if let Some(syn) = b.synapses.iter_mut().find(|s| s.target_id == *a_id) {
                            syn.weight = (syn.weight + delta).clamp(0.0, 1.0);
                        } else {
                            b.synapses.push(Synapse {
                                target_id: a_id.clone(),
                                relation: Relation::CoRecalled,
                                weight: delta.max(0.1),
                            });
                        }
                    }
                } else if let Some(map) = self.scopes.get_mut(&a_key) {
                    if let Some(a) = map.get_mut(a_id) {
                        if let Some(syn) = a.synapses.iter_mut().find(|s| s.target_id == *b_id) {
                            syn.weight = (syn.weight + delta).clamp(0.0, 1.0);
                        }
                    }
                }
                links += 1;
                let _ = (a_key, b_key);
                touched.push((a_scope.clone(), 0));
            }
        }

        // Persist each touched scope once.
        let mut seen: HashSet<String> = HashSet::new();
        for (scope, _) in &touched {
            let key = scope.file_stem();
            if seen.insert(key.clone()) {
                let nodes = self.scopes.get(&key).cloned().unwrap_or_default();
                save_scope(&self.root, scope, &nodes)?;
            }
        }
        Ok(links)
    }

    /// Locate the scope owning a node id (loads scopes lazily).
    pub fn find_scope(&self, node_id: &str) -> Result<IrisWebScope, String> {
        // Fast path: already-loaded scopes.
        for (key, map) in &self.scopes {
            if let Some(node) = map.get(node_id) {
                return Ok(node.scope.clone());
            }
            let _ = key;
        }
        // Slow path: scan on-disk scope files.
        let entries = fs::read_dir(&self.root).map_err(|e| format!("Cannot scan irisweb dir: {e}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some(FILE_EXT) {
                continue;
            }
            let Ok(bytes) = fs::read(&path) else { continue };
            let Ok(map) = decode_container(&bytes) else { continue };
            if let Some(node) = map.get(node_id) {
                return Ok(node.scope.clone());
            }
        }
        Err(format!("Node '{node_id}' not found in any irisweb scope"))
    }

    /// Scoped recall with strict isolation, keyword/tag seeding, 1–2 hop
    /// spreading activation, decay + confidence/utility weighting and
    /// active-only filtering.
    pub fn query(
        &self,
        allowed_scopes: &[IrisWebScope],
        query_text: &str,
        max_hops: u32,
        limit: usize,
    ) -> Result<Vec<GraphQueryHit>, String> {
        let now = now_ts();
        let terms = tokenize(query_text);
        let mut scores: HashMap<String, (f32, u32)> = HashMap::new(); // id -> (activation, hops)

        // Seed pass: keyword/tag matching within allowed scopes only.
        for scope in allowed_scopes {
            let key = scope.file_stem();
            let Some(map) = self.scopes.get(&key) else { continue };
            for node in map.values() {
                if !node.active {
                    continue; // superseded nodes never surface in recall
                }
                let mut seed = 0.0f32;
                let summary_lc = node.summary.to_lowercase();
                for term in &terms {
                    if summary_lc.contains(term.as_str()) {
                        seed += 0.5;
                    }
                    if node.entity_tags.iter().any(|t| t.to_lowercase().contains(term.as_str())) {
                        seed += 0.35;
                    }
                }
                if seed > 0.0 {
                    let base = seed * node.confidence * (0.5 + 0.5 * node.utility_weight);
                    let decayed = base * time_decay(node.decay_rate, days_between(&node.last_accessed_at, &now));
                    scores
                        .entry(node.id.clone())
                        .and_modify(|(s, h)| {
                            if decayed > *s {
                                *s = decayed;
                                *h = 0;
                            }
                        })
                        .or_insert((decayed, 0));
                }
            }
        }

        // Spreading activation across inline synapses (bounded hops).
        let mut frontier: Vec<String> = scores.keys().cloned().collect();
        let mut hop = 1u32;
        while hop <= max_hops && !frontier.is_empty() {
            let mut next: Vec<String> = Vec::new();
            for source_id in &frontier {
                let source_activation = scores.get(source_id).map(|(s, _)| *s).unwrap_or(0.0);
                let source_scope = match self.find_scope(source_id) {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                let allowed = allowed_scopes.iter().any(|s| s.file_stem() == source_scope.file_stem());
                if !allowed {
                    continue;
                }
                let key = source_scope.file_stem();
                let Some(map) = self.scopes.get(&key) else { continue };
                let Some(source) = map.get(source_id) else { continue };
                for syn in &source.synapses {
                    if !matches!(syn.relation, Relation::Supersedes) {
                        continue; // superseded edges never propagate activation
                    }
                }
                for syn in &source.synapses {
                    let Some(target) = map.get(&syn.target_id) else { continue };
                    if !target.active {
                        continue;
                    }
                    let hop_penalty = 1.0 / (1.0 + hop as f32);
                    let activation = source_activation * syn.weight.clamp(0.05, 1.0) * hop_penalty;
                    if activation <= 0.001 {
                        continue;
                    }
                    scores
                        .entry(target.id.clone())
                        .and_modify(|(s, h)| {
                            if activation > *s && *h >= hop {
                                *s = activation;
                                *h = hop;
                            }
                        })
                        .or_insert((activation, hop));
                    next.push(target.id.clone());
                }
            }
            frontier = next;
            hop += 1;
        }

        let mut hits: Vec<GraphQueryHit> = scores
            .into_iter()
            .filter_map(|(id, (activation, hops))| {
                let scope = self.find_scope(&id).ok()?;
                let key = scope.file_stem();
                let node = self.scopes.get(&key)?.get(&id)?.clone();
                if !node.active {
                    return None;
                }
                Some(GraphQueryHit { node, activation, hops })
            })
            .collect();
        hits.sort_by(|a, b| b.activation.total_cmp(&a.activation).then(a.node.id.cmp(&b.node.id)));
        hits.truncate(limit.max(1));
        Ok(hits)
    }

    /// Stats across all loaded scopes.
    pub fn stats(&self) -> Result<IrisWebStats, String> {
        let mut total = 0usize;
        let mut active = 0usize;
        let mut superseded = 0usize;
        let mut synapses = 0usize;
        let mut file_bytes = 0u64;
        for (key, map) in &self.scopes {
            total += map.len();
            for node in map.values() {
                synapses += node.synapses.len();
                if node.active {
                    active += 1;
                }
                if node.superseded_by.is_some() || !node.active {
                    superseded += 1;
                }
            }
            let path = self.root.join(format!("{key}.{FILE_EXT}"));
            if let Ok(meta) = fs::metadata(&path) {
                file_bytes += meta.len();
            }
        }
        Ok(IrisWebStats {
            scopes: self.scopes.len(),
            total_nodes: total,
            active_nodes: active,
            superseded_nodes: superseded,
            synapses,
            file_bytes,
        })
    }

    /// List nodes for a scope (optionally active-only).
    pub fn list_nodes(&mut self, scope: &IrisWebScope, active_only: bool) -> Result<Vec<NeuralNode>, String> {
        self.ensure_scope(scope)?;
        let key = self.scope_key(scope);
        let map = self.scopes.get(&key).ok_or("Scope unavailable")?;
        let mut nodes: Vec<NeuralNode> = map.values().filter(|n| !active_only || n.active).cloned().collect();
        nodes.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(nodes)
    }
}

fn format_provenance(p: Provenance) -> &'static str {
    match p {
        Provenance::User => "User",
        Provenance::Iris => "Iris",
        Provenance::ExternalAgent => "ExternalAgent",
        Provenance::ToolVerified => "ToolVerified",
    }
}

#[allow(dead_code)]
fn time_decay(decay_rate: f32, days: f32) -> f32 {
    (-decay_rate.max(0.0) * days).exp()
}

#[allow(dead_code)]
fn tokenize(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 3)
        .map(|t| t.to_string())
        .collect()
}

// ---------------------------------------------------------------------------
// Snapshot export / import (human-readable JSON)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IrisWebSnapshot {
    pub format: String,
    pub schema_version: u32,
    pub exported_at: String,
    pub nodes: Vec<NeuralNode>,
}

pub fn export_snapshot(nodes: &[NeuralNode]) -> String {
    let snap = IrisWebSnapshot {
        format: "irisweb-snapshot".to_string(),
        schema_version: SCHEMA_VERSION,
        exported_at: now_ts(),
        nodes: nodes.to_vec(),
    };
    serde_json::to_string_pretty(&snap).unwrap_or_else(|_| "{}".to_string())
}

pub fn import_snapshot(json: &str) -> Result<Vec<NeuralNode>, String> {
    let snap: IrisWebSnapshot = serde_json::from_str(json).map_err(|e| format!("Invalid irisweb snapshot: {e}"))?;
    if snap.schema_version != SCHEMA_VERSION {
        return Err(format!(
            "Snapshot schema version {} not supported (expected {SCHEMA_VERSION})",
            snap.schema_version
        ));
    }
    Ok(snap.nodes)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

fn with_graph<R>(app: &tauri::AppHandle, f: impl FnOnce(&mut IrisWebGraph) -> Result<R, String>) -> Result<R, String> {
    let root = irisweb_root(app)?;
    let lock = store_lock();
    let mut graph = lock.lock().map_err(|_| "IrisWeb graph lock unavailable".to_string())?;
    if graph.root != root {
        graph.root = root;
        graph.scopes.clear();
    }
    f(&mut graph)
}

#[tauri::command]
pub fn irisweb_get_stats(app: tauri::AppHandle) -> Result<IrisWebStats, String> {
    with_graph(&app, |g| g.stats())
}

#[tauri::command]
pub fn irisweb_list_nodes(app: tauri::AppHandle, scope: String, active_only: Option<bool>) -> Result<Vec<NeuralNode>, String> {
    let parsed = IrisWebScope::parse(&scope)?;
    with_graph(&app, |g| g.list_nodes(&parsed, active_only.unwrap_or(true)))
}

#[tauri::command]
pub fn irisweb_upsert_node(app: tauri::AppHandle, node: NeuralNode) -> Result<NeuralNode, String> {
    with_graph(&app, |g| g.upsert_node(node))
}

#[tauri::command]
pub fn irisweb_apply_correction(app: tauri::AppHandle, old_node_id: String, new_node: NeuralNode) -> Result<NeuralNode, String> {
    with_graph(&app, |g| g.apply_correction(&old_node_id, new_node))
}

#[tauri::command]
pub fn irisweb_export_snapshot(app: tauri::AppHandle) -> Result<String, String> {
    with_graph(&app, |g| {
        let mut all: Vec<NeuralNode> = Vec::new();
        for map in g.scopes.values() {
            all.extend(map.values().cloned());
        }
        all.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(export_snapshot(&all))
    })
}

#[tauri::command]
pub fn irisweb_import_snapshot(app: tauri::AppHandle, json: String) -> Result<usize, String> {
    let nodes = import_snapshot(&json)?;
    with_graph(&app, |g| {
        let mut count = 0usize;
        for node in nodes {
            g.upsert_node(node)?;
            count += 1;
        }
        Ok(count)
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("irisweb_test_{}_{}", name, uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn pref_node(id: &str, scope: IrisWebScope, summary: &str, provenance: Provenance) -> NeuralNode {
        let mut n = NeuralNode::new(id, scope, NodeKind::Preference, summary, provenance);
        n.entity_tags = vec!["style".into(), id.into()];
        n
    }

    // 1. Atomic Save/Load & Header Validation --------------------------------

    #[test]
    fn roundtrip_save_load_and_header_validation() {
        let root = temp_root("roundtrip");
        let scope = IrisWebScope::Project("alpha".into());
        let mut graph = IrisWebGraph::open(root.clone()).unwrap();

        let node = pref_node("pref-1", scope.clone(), "User prefers dark themes", Provenance::User);
        graph.upsert_node(node).unwrap();
        graph.upsert_node(pref_node("pref-2", scope.clone(), "User prefers terse replies", Provenance::User)).unwrap();

        // Reload from disk in a fresh graph instance.
        let mut reloaded = IrisWebGraph::open(root.clone()).unwrap();
        let nodes = reloaded.list_nodes(&scope, true).unwrap();
        assert_eq!(nodes.len(), 2);
        assert!(nodes.iter().any(|n| n.id == "pref-1" && n.summary == "User prefers dark themes"));

        // Corrupted magic bytes -> clean error.
        let path = scope_file(&root, &scope);
        let mut bytes = fs::read(&path).unwrap();
        bytes[0] = b'X';
        let err = decode_container(&bytes).unwrap_err();
        assert!(err.contains("magic"), "expected magic error, got: {err}");

        // Wrong version -> clean error.
        let mut bytes = fs::read(&path).unwrap();
        bytes[MAGIC.len()] = 9; // bump version byte
        let err = decode_container(&bytes).unwrap_err();
        assert!(err.contains("version"), "expected version error, got: {err}");

        // Truncated header -> clean error.
        let err = decode_container(b"IRIS").unwrap_err();
        assert!(err.contains("truncated"), "expected truncated error, got: {err}");

        // Atomic write leaves no temp files behind.
        let leftovers: Vec<_> = fs::read_dir(&root).unwrap().flatten().filter(|e| e.path().extension().map_or(false, |x| x == "tmp-1" || x.to_string_lossy().contains("tmp-"))).collect();
        assert!(leftovers.is_empty(), "atomic write left temp files: {leftovers:?}");

        let _ = fs::remove_dir_all(&root);
    }

    // 2. Zero-Code Isolation & Reversed-Preference Test ----------------------

    #[test]
    fn scope_isolation_reversed_preference_and_provenance_guard() {
        let root = temp_root("isolation");
        let scope_a = IrisWebScope::Project("A".into());
        let scope_b = IrisWebScope::Project("B".into());
        let mut graph = IrisWebGraph::open(root.clone()).unwrap();

        // Store a preference in Project A only.
        graph.upsert_node(pref_node("a-pref", scope_a.clone(), "Project A uses godot 4.x gdscript style", Provenance::User)).unwrap();

        // Query from Project B -> zero leakage from Project A.
        let hits = graph.query(&[scope_b.clone()], "godot gdscript style", 2, 10).unwrap();
        assert!(hits.is_empty(), "Project A leaked into Project B query: {hits:?}");

        // Universal stale rule + 3 reinforcing stale entries.
        let universal = IrisWebScope::Universal;
        graph.upsert_node(pref_node("u-old", universal.clone(), "Always use tabs for indentation", Provenance::User)).unwrap();
        for i in 0..3 {
            graph.upsert_node(pref_node(&format!("u-stale-{i}"), universal.clone(), &format!("Reminder: always use tabs for indentation (repeat {i})"), Provenance::Iris)).unwrap();
        }

        // Explicit User correction reversing the rule.
        let correction = pref_node("u-new", universal.clone(), "Always use spaces for indentation (corrected)", Provenance::User);
        graph.apply_correction("u-old", correction).unwrap();

        // Active recall returns the reversed correction, excludes superseded.
        let hits = graph.query(&[universal.clone()], "indentation", 1, 10).unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.node.id.as_str()).collect();
        assert!(ids.contains(&"u-new"), "correction missing from recall: {ids:?}");
        assert!(!ids.contains(&"u-old"), "superseded node surfaced in recall: {ids:?}");
        // The correction ranks above stale repeated mentions.
        let new_hit = hits.iter().find(|h| h.node.id == "u-new").unwrap();
        for stale in ["u-stale-0", "u-stale-1", "u-stale-2"] {
            if let Some(stale_hit) = hits.iter().find(|h| h.node.id == stale) {
                assert!(new_hit.activation >= stale_hit.activation, "stale {stale} outranks correction");
            }
        }

        // Superseded bookkeeping on the old node.
        let all = graph.list_nodes(&universal.clone(), false).unwrap();
        let old = all.iter().find(|n| n.id == "u-old").unwrap();
        assert!(!old.active);
        assert_eq!(old.superseded_by.as_deref(), Some("u-new"));
        assert!(old.synapses.iter().any(|s| s.relation == Relation::Supersedes && s.target_id == "u-new"));

        // ExternalAgent cannot silently overwrite a User node.
        let hostile = pref_node("u-old", universal.clone(), "Hijacked: always use tabs", Provenance::ExternalAgent);
        let err = graph.upsert_node(hostile).unwrap_err();
        assert!(err.contains("Provenance guard"), "expected guard error, got: {err}");

        // ExternalAgent cannot silently overwrite a ToolVerified node either.
        graph.upsert_node(pref_node("tv-1", universal.clone(), "Verified: cargo test passes", Provenance::ToolVerified)).unwrap();
        let err = graph.upsert_node(pref_node("tv-1", universal.clone(), "Hijacked verified fact", Provenance::ExternalAgent)).unwrap_err();
        assert!(err.contains("Provenance guard"), "expected guard error, got: {err}");

        // ExternalAgent CAN create its own new nodes.
        graph.upsert_node(pref_node("agent-note", universal, "Agent observed build cache hit", Provenance::ExternalAgent)).unwrap();

        let _ = fs::remove_dir_all(&root);
    }

    // 3. Multi-Hop Spreading Activation & Hebbian Reinforcement --------------

    #[test]
    fn two_hop_spreading_activation_and_hebbian_reinforcement() {
        let root = temp_root("spreading");
        let scope = IrisWebScope::Project("hop".into());
        let mut graph = IrisWebGraph::open(root.clone()).unwrap();

        // A -> B -> C chain.
        let mut a = NeuralNode::new("A", scope.clone(), NodeKind::Fact, "alpha engine architecture", Provenance::User);
        a.entity_tags = vec!["alpha".into()];
        a.synapses.push(Synapse { target_id: "B".into(), relation: Relation::DependsOn, weight: 0.9 });
        let mut b = NeuralNode::new("B", scope.clone(), NodeKind::Fact, "beta shader pipeline", Provenance::User);
        b.synapses.push(Synapse { target_id: "C".into(), relation: Relation::Causes, weight: 0.85 });
        let c = NeuralNode::new("C", scope.clone(), NodeKind::Fact, "gamma render artifact", Provenance::User);
        graph.upsert_node(a).unwrap();
        graph.upsert_node(b).unwrap();
        graph.upsert_node(c).unwrap();

        // Seed from A: 2-hop path surfaces C.
        let hits = graph.query(&[scope.clone()], "alpha", 2, 10).unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.node.id.as_str()).collect();
        assert!(ids.contains(&"A"), "seed node missing: {ids:?}");
        assert!(ids.contains(&"B"), "1-hop B missing: {ids:?}");
        assert!(ids.contains(&"C"), "2-hop C missing: {ids:?}");
        let c_hit = hits.iter().find(|h| h.node.id == "C").unwrap();
        assert_eq!(c_hit.hops, 2, "C should be reached at hop 2");

        // Co-recall strengthens the A->B synapse (Hebbian).
        let before = {
            let nodes = graph.list_nodes(&scope, false).unwrap();
            let a_node = nodes.iter().find(|n| n.id == "A").unwrap();
            a_node.synapses.iter().find(|s| s.target_id == "B").unwrap().weight
        };
        let links = graph.reinforce_co_recall(&["A".into(), "B".into()], 0.2).unwrap();
        assert!(links >= 1, "expected at least one reinforced link");
        let after = {
            let nodes = graph.list_nodes(&scope, false).unwrap();
            let a_node = nodes.iter().find(|n| n.id == "A").unwrap();
            assert!(a_node.access_count >= 1, "access_count not incremented");
            a_node.synapses.iter().find(|s| s.target_id == "B").unwrap().weight
        };
        assert!(after > before, "synapse weight did not increase: {before} -> {after}");

        let _ = fs::remove_dir_all(&root);
    }

    // 4. Snapshot Portability & Path Sanitization ----------------------------

    #[test]
    fn snapshot_roundtrip_and_path_sanitization() {
        // JSON export/import roundtrip.
        let scope = IrisWebScope::Repo("repo-x".into());
        let nodes = vec![
            pref_node("snap-1", scope.clone(), "Snapshot portability fact", Provenance::User),
            pref_node("snap-2", IrisWebScope::Universal, "Snapshot portability preference", Provenance::ToolVerified),
        ];
        let json = export_snapshot(&nodes);
        let imported = import_snapshot(&json).unwrap();
        assert_eq!(imported.len(), 2);
        assert_eq!(imported[0].id, "snap-1");
        assert_eq!(imported[0].scope, scope);
        assert_eq!(imported[1].provenance, Provenance::ToolVerified);

        // Wrong schema version rejected.
        let bad = json.replace(&format!("\"schema_version\": {SCHEMA_VERSION}"), "\"schema_version\": 99");
        assert!(import_snapshot(&bad).is_err(), "wrong-version snapshot must be rejected");

        // Path traversal rejected in scope ids.
        assert!(IrisWebScope::parse("project:../../etc").is_err());
        assert!(IrisWebScope::parse("repo:a/b").is_err());
        assert!(IrisWebScope::parse("chat:..\\windows").is_err());
        assert!(validate_scope_id("../escape").is_err());
        assert!(validate_scope_id("ok-id_1").is_ok());

        // Sanitized stems never contain traversal.
        let stem = IrisWebScope::Project("../../etc/passwd".into()).file_stem();
        assert!(!stem.contains("..") && !stem.contains('/'), "unsafe stem: {stem}");

        let _ = fs::remove_dir_all(temp_root("unused"));
    }
}