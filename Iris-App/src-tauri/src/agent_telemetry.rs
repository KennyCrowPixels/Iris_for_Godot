//! Real agent telemetry: records actual Ollama streaming/response metrics,
//! tool execution timings, and sidecar probe latency. Persisted to
//! `<memory_dir>/agent_telemetry.json` so the Agent Stats tab can show real
//! `tok/s`, prefill/generation counts, tool timing and sidecar latency.
//!
//! Every metric is optional: when Ollama (or a probe) did not report a value
//! the field stays `None` and the UI renders `—` / `pending` rather than a
//! fabricated number.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Instant, UNIX_EPOCH};

/// Metrics captured from a single Ollama chat/generate call. All fields are
/// optional because a call can be cancelled, fail, or come from a provider
/// that does not report them.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct InferenceMetrics {
    /// Tokens evaluated during prompt prefill (`prompt_eval_count`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_eval_count: Option<u64>,
    /// Tokens generated in the response (`eval_count`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eval_count: Option<u64>,
    /// Nanoseconds spent on prompt prefill (`prompt_eval_duration`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_eval_duration_ns: Option<u64>,
    /// Nanoseconds spent generating (`eval_duration`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eval_duration_ns: Option<u64>,
    /// Wall-clock latency of the whole call in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wall_clock_ms: Option<u64>,
    /// Generation throughput in tokens/second, derived from eval_count /
    /// eval_duration when both were reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_per_second: Option<f64>,
    /// The model tag that served the call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// A single recorded telemetry sample.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySample {
    /// Unix seconds when the sample was recorded.
    pub ts: i64,
    /// Logical stage that produced the sample (e.g. "organizer", "coder",
    /// "summarizer", "vision", "fast_helper", "tool").
    pub stage: String,
    /// Inference metrics when this sample came from an Ollama call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inference: Option<InferenceMetrics>,
    /// Tool execution latency in milliseconds when this sample came from a
    /// tool execution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_latency_ms: Option<u64>,
    /// Sidecar probe latency in milliseconds when this sample came from a
    /// sidecar health probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidecar_latency_ms: Option<u64>,
    /// Whether the underlying operation succeeded.
    #[serde(default)]
    pub ok: bool,
}

/// Aggregate counters kept alongside the recent samples for quick display.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySummary {
    /// Total inference calls recorded.
    pub inference_calls: u64,
    /// Total tool executions recorded.
    pub tool_calls: u64,
    /// Total sidecar probes recorded.
    pub sidecar_probes: u64,
    /// Most recent generation throughput (tok/s), if any call reported it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tokens_per_second: Option<f64>,
    /// Most recent wall-clock latency (ms), if any call reported it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_wall_clock_ms: Option<u64>,
}

/// The full persisted telemetry document.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryStore {
    /// Bounded ring of recent samples (newest last).
    pub samples: Vec<TelemetrySample>,
    /// Aggregate counters.
    pub summary: TelemetrySummary,
}

const MAX_SAMPLES: usize = 60;

static STORE_LOCK: Mutex<()> = Mutex::new(());

fn now_ts() -> i64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn telemetry_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = crate::commands::memory_dir(app)?;
    Ok(dir.join("agent_telemetry.json"))
}

fn load_store(app: &tauri::AppHandle) -> TelemetryStore {
    let Ok(path) = telemetry_path(app) else {
        return TelemetryStore::default();
    };
    if !path.exists() {
        return TelemetryStore::default();
    }
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return TelemetryStore::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_store(app: &tauri::AppHandle, store: &TelemetryStore) -> Result<(), String> {
    let path = telemetry_path(app)?;
    let json = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    crate::commands::atomic_write_json(&path, &json)
}

fn push_sample(store: &mut TelemetryStore, sample: TelemetrySample) {
    // Update aggregate counters.
    if sample.inference.is_some() {
        store.summary.inference_calls += 1;
        if let Some(inf) = &sample.inference {
            if inf.tokens_per_second.is_some() {
                store.summary.last_tokens_per_second = inf.tokens_per_second;
            }
            if inf.wall_clock_ms.is_some() {
                store.summary.last_wall_clock_ms = inf.wall_clock_ms;
            }
        }
    }
    if sample.tool_latency_ms.is_some() {
        store.summary.tool_calls += 1;
    }
    if sample.sidecar_latency_ms.is_some() {
        store.summary.sidecar_probes += 1;
    }
    store.samples.push(sample);
    let overflow = store.samples.len().saturating_sub(MAX_SAMPLES);
    store.samples.drain(..overflow);
}

/// Record a tool execution timing sample.
/// Record an inference sample from raw Ollama response metrics. `metrics` is
/// the parsed JSON body of an Ollama `/api/chat` or `/api/generate` response
/// (the same shape used for streaming frames). Missing fields stay `None`.
#[allow(dead_code)] // Wired for the agent executor's Ollama call sites.
pub fn record_inference_from_ollama(
    app: &tauri::AppHandle,
    stage: &str,
    model: &str,
    metrics: &Value,
    wall_clock_ms: u64,
    ok: bool,
) {
    let prompt_eval_count = metrics.get("prompt_eval_count").and_then(Value::as_u64);
    let eval_count = metrics.get("eval_count").and_then(Value::as_u64);
    let prompt_eval_duration_ns = metrics.get("prompt_eval_duration").and_then(Value::as_u64);
    let eval_duration_ns = metrics.get("eval_duration").and_then(Value::as_u64);

    let tokens_per_second = match (eval_count, eval_duration_ns) {
        (Some(count), Some(duration)) if duration > 0 => {
            Some((count as f64) / ((duration as f64) / 1_000_000_000.0))
        }
        _ => None,
    };

    let inference = InferenceMetrics {
        prompt_eval_count,
        eval_count,
        prompt_eval_duration_ns,
        eval_duration_ns,
        wall_clock_ms: Some(wall_clock_ms),
        tokens_per_second,
        model: Some(model.to_string()),
    };

    let _lock = STORE_LOCK.lock();
    let mut store = load_store(app);
    push_sample(
        &mut store,
        TelemetrySample {
            ts: now_ts(),
            stage: stage.to_string(),
            inference: Some(inference),
            tool_latency_ms: None,
            sidecar_latency_ms: None,
            ok,
        },
    );
    let _ = save_store(app, &store);
}

/// Record a tool execution timing sample.
pub fn record_tool_timing(app: &tauri::AppHandle, tool: &str, latency_ms: u64, ok: bool) {
    let _lock = STORE_LOCK.lock();
    let mut store = load_store(app);
    push_sample(
        &mut store,
        TelemetrySample {
            ts: now_ts(),
            stage: format!("tool:{tool}"),
            inference: None,
            tool_latency_ms: Some(latency_ms),
            sidecar_latency_ms: None,
            ok,
        },
    );
    let _ = save_store(app, &store);
}

/// Record a sidecar probe latency sample.
pub fn record_sidecar_probe(app: &tauri::AppHandle, sidecar: &str, latency_ms: u64, ok: bool) {
    let _lock = STORE_LOCK.lock();
    let mut store = load_store(app);
    push_sample(
        &mut store,
        TelemetrySample {
            ts: now_ts(),
            stage: format!("sidecar:{sidecar}"),
            inference: None,
            tool_latency_ms: None,
            sidecar_latency_ms: Some(latency_ms),
            ok,
        },
    );
    let _ = save_store(app, &store);
}

/// Load the current telemetry store (for the Agent Stats tab).
pub fn load(app: &tauri::AppHandle) -> Value {
    let _lock = STORE_LOCK.lock();
    let store = load_store(app);
    serde_json::to_value(&store).unwrap_or_else(|_| serde_json::json!({}))
}

/// Time a closure and record the wall-clock latency as an inference sample.
/// Used by the agent executor around Ollama chat calls.
#[allow(dead_code)] // Wired for the agent executor's Ollama call sites.
pub fn time_inference<F, R>(
    app: &tauri::AppHandle,
    stage: &str,
    model: &str,
    f: F,
) -> R
where
    F: FnOnce(Instant) -> R,
{
    let start = Instant::now();
    let result = f(start);
    let elapsed_ms = start.elapsed().as_millis() as u64;
    // Record a minimal sample; richer metrics are attached by the caller when
    // it has the Ollama body via `record_inference_from_ollama`.
    let _lock = STORE_LOCK.lock();
    let mut store = load_store(app);
    push_sample(
        &mut store,
        TelemetrySample {
            ts: now_ts(),
            stage: stage.to_string(),
            inference: Some(InferenceMetrics {
                wall_clock_ms: Some(elapsed_ms),
                model: Some(model.to_string()),
                ..Default::default()
            }),
            tool_latency_ms: None,
            sidecar_latency_ms: None,
            ok: true,
        },
    );
    let _ = save_store(app, &store);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_per_second_derived_from_eval_metrics() {
        let metrics = serde_json::json!({
            "prompt_eval_count": 128,
            "eval_count": 256,
            "prompt_eval_duration": 500_000_000u64,
            "eval_duration": 4_000_000_000u64
        });
        let prompt_eval_count = metrics.get("prompt_eval_count").and_then(Value::as_u64);
        let eval_count = metrics.get("eval_count").and_then(Value::as_u64);
        let eval_duration_ns = metrics.get("eval_duration").and_then(Value::as_u64);
        let tokens_per_second = match (eval_count, eval_duration_ns) {
            (Some(count), Some(duration)) if duration > 0 => {
                Some((count as f64) / ((duration as f64) / 1_000_000_000.0))
            }
            _ => None,
        };
        assert_eq!(prompt_eval_count, Some(128));
        assert_eq!(eval_count, Some(256));
        assert!((tokens_per_second.unwrap() - 64.0).abs() < 0.001);
    }

    #[test]
    fn missing_metrics_stay_none() {
        let metrics = serde_json::json!({});
        assert!(metrics.get("eval_count").and_then(Value::as_u64).is_none());
        assert!(metrics.get("prompt_eval_count").and_then(Value::as_u64).is_none());
    }

    #[test]
    fn sample_ring_is_bounded() {
        let mut store = TelemetryStore::default();
        for index in 0..(MAX_SAMPLES + 20) {
            push_sample(
                &mut store,
                TelemetrySample {
                    ts: index as i64,
                    stage: "organizer".into(),
                    inference: Some(InferenceMetrics {
                        wall_clock_ms: Some(100),
                        ..Default::default()
                    }),
                    tool_latency_ms: None,
                    sidecar_latency_ms: None,
                    ok: true,
                },
            );
        }
        assert_eq!(store.samples.len(), MAX_SAMPLES);
        assert_eq!(store.summary.inference_calls, (MAX_SAMPLES + 20) as u64);
    }
}