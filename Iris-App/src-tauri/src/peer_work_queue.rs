#![allow(dead_code)]

// PC-W2C-1 (pc/wave2-queue-and-sidecar): shared dynamic peer work queue.
// Persisted at `<app_data_dir>/peer_work_queue.json` and exposed via the
// bearer-authed `/api/peer/queue*` routes in controller_server.rs.
//
// Hop budget: items may never carry more than MAX_ITEM_HOPS hops (mirrors
// peer_mesh_client::DEFAULT_MAX_HOPS = 3) so a job cannot ping-pong between
// machines forever.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// Maximum hop count any queue item may carry (PC-W2A hop budget).
pub const MAX_ITEM_HOPS: u8 = 3;

/// Filename of the persisted queue inside `<app_data_dir>`.
pub const QUEUE_FILENAME: &str = "peer_work_queue.json";

/// Work classification for a peer queue item.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PeerWorkKind {
    Design,
    Build,
    Review,
    Verify,
}

/// Lifecycle state of a queue item.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PeerWorkStatus {
    Queued,
    InProgress,
    Done,
    Blocked,
    Cancelled,
}

/// One unit of delegated work moving through the mesh.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerWorkItem {
    pub id: String,
    pub title: String,
    pub objective: String,
    pub kind: PeerWorkKind,
    pub status: PeerWorkStatus,
    pub priority: i32,
    pub from_device_id: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub spec_path: Option<String>,
    pub hop_count: u8,
    pub created_at_epoch_secs: u64,
    pub updated_at_epoch_secs: u64,
    #[serde(default)]
    pub notes: Option<String>,
}

/// Load the queue from `path`. A missing file is an empty queue; malformed
/// JSON is an error so a corrupt file is never silently overwritten.
pub fn load_queue_from(path: &Path) -> Result<Vec<PeerWorkItem>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(path).map_err(|e| format!("peer work queue read failed: {e}"))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&raw).map_err(|e| format!("peer work queue JSON invalid: {e}"))
}

/// Atomically persist the queue: write to `<path>.tmp` then rename over the
/// target so readers never observe a half-written file.
pub fn save_queue_to(path: &Path, items: &[PeerWorkItem]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("peer work queue dir create failed: {e}"))?;
    }
    let json = serde_json::to_string_pretty(items).map_err(|e| format!("peer work queue serialize failed: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("peer work queue temp write failed: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("peer work queue rename failed: {e}"))?;
    Ok(())
}

/// Append an item to the queue. Rejects duplicate ids and items whose
/// `hop_count` exceeds the hop budget.
pub fn enqueue_item(items: &mut Vec<PeerWorkItem>, item: PeerWorkItem) -> Result<(), String> {
    if item.id.trim().is_empty() {
        return Err("queue item id must not be empty".into());
    }
    if item.hop_count > MAX_ITEM_HOPS {
        return Err(format!(
            "hop budget exceeded: item carries {} hops, limit {MAX_ITEM_HOPS}",
            item.hop_count
        ));
    }
    if items.iter().any(|existing| existing.id == item.id) {
        return Err(format!("duplicate queue item id: {}", item.id));
    }
    items.push(item);
    Ok(())
}

/// Reorder ONLY `queued` items according to `ordered_ids`. Queued items not
/// listed keep their relative order at the tail of the queued section;
/// `in_progress`/`done`/`blocked`/`cancelled` items are left untouched and
/// keep their relative order after the queued section. Unknown ids in
/// `ordered_ids` are ignored. `reason` is recorded in the returned audit
/// string (callers may log it; no secrets).
pub fn reorder_queued_items(items: &mut Vec<PeerWorkItem>, ordered_ids: &[String], reason: &str) -> String {
    let mut queued: Vec<PeerWorkItem> = items
        .iter()
        .filter(|item| item.status == PeerWorkStatus::Queued)
        .cloned()
        .collect();
    let mut others: Vec<PeerWorkItem> = items
        .iter()
        .filter(|item| item.status != PeerWorkStatus::Queued)
        .cloned()
        .collect();

    let mut reordered: Vec<PeerWorkItem> = Vec::with_capacity(queued.len());
    let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
    for id in ordered_ids {
        if used.contains(id) {
            continue;
        }
        if let Some(pos) = queued.iter().position(|item| item.id == *id) {
            used.insert(id.clone());
            reordered.push(queued.remove(pos));
        }
    }
    // Unspecified queued items keep their relative order at the tail.
    reordered.append(&mut queued);

    let count = reordered.len();
    let mut merged = reordered;
    merged.append(&mut others);
    *items = merged;
    format!("reordered {} queued item(s); reason: {}", count, reason)
}

/// Claim the first `queued` item (highest priority first, then insertion
/// order) and mark it `in_progress`. Returns the claimed item.
pub fn claim_next_queued(items: &mut Vec<PeerWorkItem>, _device_id: &str, now_secs: u64) -> Option<PeerWorkItem> {
    let best = items
        .iter()
        .enumerate()
        .filter(|(_, item)| item.status == PeerWorkStatus::Queued)
        .min_by_key(|(_, item)| (std::cmp::Reverse(item.priority), item.created_at_epoch_secs))
        .map(|(idx, _)| idx)?;
    let item = &mut items[best];
    item.status = PeerWorkStatus::InProgress;
    item.updated_at_epoch_secs = now_secs;
    Some(item.clone())
}

/// Transition an item to `status`, stamping `updated_at_epoch_secs`.
pub fn update_item_status(items: &mut Vec<PeerWorkItem>, id: &str, status: PeerWorkStatus, now_secs: u64) -> Result<(), String> {
    let item = items
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or_else(|| format!("queue item not found: {id}"))?;
    item.status = status;
    item.updated_at_epoch_secs = now_secs;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, status: PeerWorkStatus, priority: i32, created: u64) -> PeerWorkItem {
        PeerWorkItem {
            id: id.to_string(),
            title: format!("Task {id}"),
            objective: "do the thing".into(),
            kind: PeerWorkKind::Build,
            status,
            priority,
            from_device_id: "mac-1".into(),
            branch: None,
            spec_path: None,
            hop_count: 1,
            created_at_epoch_secs: created,
            updated_at_epoch_secs: created,
            notes: None,
        }
    }

    #[test]
    fn enqueue_appends_and_rejects_duplicate_ids() {
        let mut items = Vec::new();
        enqueue_item(&mut items, item("a", PeerWorkStatus::Queued, 0, 1)).unwrap();
        enqueue_item(&mut items, item("b", PeerWorkStatus::Queued, 0, 2)).unwrap();
        assert_eq!(items.len(), 2);
        let err = enqueue_item(&mut items, item("a", PeerWorkStatus::Queued, 0, 3)).unwrap_err();
        assert!(err.contains("duplicate"));
        assert_eq!(items.len(), 2);
    }

    #[test]
    fn enqueue_rejects_over_budget_hop_count() {
        let mut items = Vec::new();
        let mut bad = item("x", PeerWorkStatus::Queued, 0, 1);
        bad.hop_count = MAX_ITEM_HOPS + 1;
        let err = enqueue_item(&mut items, bad).unwrap_err();
        assert!(err.contains("hop budget"));
        assert!(items.is_empty());
        // Exactly at the budget is fine.
        let mut ok = item("y", PeerWorkStatus::Queued, 0, 1);
        ok.hop_count = MAX_ITEM_HOPS;
        enqueue_item(&mut items, ok).unwrap();
        assert_eq!(items.len(), 1);
    }

    #[test]
    fn reorder_preserves_in_progress_items_and_tail_order() {
        let mut items = vec![
            item("q1", PeerWorkStatus::Queued, 0, 1),
            item("active", PeerWorkStatus::InProgress, 0, 2),
            item("q2", PeerWorkStatus::Queued, 0, 3),
            item("done", PeerWorkStatus::Done, 0, 4),
            item("q3", PeerWorkStatus::Queued, 0, 5),
        ];
        reorder_queued_items(&mut items, &["q2".into(), "q3".into(), "ghost".into()], "bump q2");
        let ids: Vec<&str> = items.iter().map(|item| item.id.as_str()).collect();
        // Queued section reordered; unspecified queued item q1 at tail of that
        // section; non-queued items untouched and after it.
        assert_eq!(ids, vec!["q2", "q3", "q1", "active", "done"]);
        assert_eq!(items[3].status, PeerWorkStatus::InProgress);
    }

    #[test]
    fn claim_next_takes_highest_priority_then_oldest() {
        let mut items = vec![
            item("low", PeerWorkStatus::Queued, 0, 10),
            item("high", PeerWorkStatus::Queued, 5, 11),
            item("old-high", PeerWorkStatus::Queued, 5, 9),
        ];
        let claimed = claim_next_queued(&mut items, "pc-1", 100).expect("should claim");
        assert_eq!(claimed.id, "old-high");
        assert_eq!(claimed.status, PeerWorkStatus::InProgress);
        assert_eq!(claimed.updated_at_epoch_secs, 100);
        assert_eq!(items[0].status, PeerWorkStatus::Queued);
        assert_eq!(items[1].status, PeerWorkStatus::Queued);
        assert!(claim_next_queued(&mut items, "pc-1", 101).unwrap().id == "high");
        assert_eq!(claim_next_queued(&mut items, "pc-1", 102).unwrap().id, "low");
        assert!(claim_next_queued(&mut items, "pc-1", 103).is_none());
    }

    #[test]
    fn update_status_stamps_time_and_rejects_unknown_id() {
        let mut items = vec![item("a", PeerWorkStatus::InProgress, 0, 1)];
        update_item_status(&mut items, "a", PeerWorkStatus::Blocked, 77).unwrap();
        assert_eq!(items[0].status, PeerWorkStatus::Blocked);
        assert_eq!(items[0].updated_at_epoch_secs, 77);
        assert!(update_item_status(&mut items, "zzz", PeerWorkStatus::Done, 78).is_err());
    }

    #[test]
    fn queue_roundtrips_through_disk() {
        let dir = std::env::temp_dir().join(format!("iris_peer_queue_test_{}", uuid::Uuid::new_v4().simple()));
        let path = dir.join(QUEUE_FILENAME);
        let mut items = Vec::new();
        enqueue_item(&mut items, item("a", PeerWorkStatus::Queued, 2, 1)).unwrap();
        enqueue_item(&mut items, item("b", PeerWorkStatus::Done, 0, 2)).unwrap();
        save_queue_to(&path, &items).unwrap();
        let loaded = load_queue_from(&path).unwrap();
        assert_eq!(loaded, items);
        assert!(!path.with_extension("json.tmp").exists());
        // Missing file loads as an empty queue.
        let missing = dir.join("absent.json");
        assert!(load_queue_from(&missing).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }
}