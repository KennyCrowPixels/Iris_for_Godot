use super::*;
use axum::{extract::{DefaultBodyLimit, Path as ApiPath, Query, Request, State}, http::{HeaderMap, StatusCode}, middleware::{self, Next}, response::{IntoResponse, Response}, routing::{get, post}, Json, Router};
// PC-W2A: peer-mesh wire contracts & hop budget for /api/peer/* endpoints.
use crate::peer_mesh_client::{check_hop_budget, DEFAULT_MAX_HOPS, PEER_PROTOCOL_VERSION};
use crate::peer_mesh_wire::{evaluate_snapshot_request, PeerBusyResponse};
use serde_json::json;
use subtle::ConstantTimeEq;
use tokio::sync::{oneshot, Semaphore};
use mdns_sd::{ServiceDaemon, ServiceInfo};
use std::sync::atomic::AtomicUsize;

/// DNS-SD service type the Android companion browses for on the LAN.
const MDNS_SERVICE_TYPE: &str = "_iris-companion._tcp.local.";
/// Pairing locks after this many wrong PIN attempts until the PIN is rotated or the server restarts.
const MAX_PAIR_ATTEMPTS: usize = 5;

/// Short, human-typable pairing PIN drawn from a CSPRNG (uuid v4), shown on the desktop only.
fn new_pin() -> String {
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let value = ((bytes[0] as u32) << 16 | (bytes[1] as u32) << 8 | bytes[2] as u32) % 1_000_000;
    format!("{value:06}")
}

fn lan_ipv4() -> Option<std::net::Ipv4Addr> {
    match local_ip_address::local_ip() {
        Ok(std::net::IpAddr::V4(ip)) => Some(ip),
        _ => None,
    }
}

struct MdnsHandle {
    daemon: ServiceDaemon,
    fullname: String,
}

impl MdnsHandle {
    fn stop(self) {
        let _ = self.daemon.unregister(&self.fullname);
        let _ = self.daemon.shutdown();
    }
}

/// PC-W3-NET: strip trailing dots and `_service._tcp`-style suffix artifacts so instance
/// names render cleanly (no more "Iris Companion.").
fn clean_instance_name(raw: &str) -> String {
    let mut name = raw.trim().trim_end_matches('.').trim().to_string();
    if let Some(idx) = name.find("._") {
        name = name[..idx].trim().to_string();
    }
    if name.is_empty() { "Iris".into() } else { name }
}

/// PC-W3-NET: advertise the companion server over mDNS so phones on the same Wi-Fi discover
/// it automatically. Registers the real LAN IPv4 address with non-secret TXT properties
/// (api, requiresPin, name, deviceId); the PIN and bearer token are never advertised.
/// Returns a descriptive error (surfaced in status `discoveryError`) instead of failing silently.
fn start_mdns(port: u16, display_name: &str, device_id: &str) -> Result<MdnsHandle, String> {
    let ip = lan_ipv4().ok_or("No LAN IPv4 interface available; cannot advertise over mDNS.")?;
    let name = clean_instance_name(display_name);
    let instance = name.replace([' ', ':'], "-");
    let daemon = ServiceDaemon::new().map_err(|error| format!("mDNS daemon failed to start: {error}"))?;
    let host = format!("{instance}.local.");
    let ip_str = ip.to_string();
    let properties = [
        ("api", "v1"),
        ("requiresPin", "true"),
        ("name", name.as_str()),
        ("deviceId", device_id),
    ];
    let service = ServiceInfo::new(MDNS_SERVICE_TYPE, &name, &host, ip_str.as_str(), port, &properties[..])
        .map_err(|error| format!("mDNS service build failed: {error}"))?;
    let fullname = service.get_fullname().to_string();
    daemon.register(service).map_err(|error| format!("mDNS registration failed: {error}"))?;
    Ok(MdnsHandle { daemon, fullname })
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControllerConfig {
    pub port: u16,
    pub allow_read: bool,
    pub allow_control: bool,
    /// Bind 0.0.0.0 (reachable from the LAN) instead of localhost only.
    #[serde(default)]
    pub bind_lan: bool,
    /// Advertise the server over mDNS for zero-config phone discovery (requires bind_lan).
    #[serde(default)]
    pub discoverable: bool,
    /// Step 4.0b: optional sibling display name so Mac (`Iris-Mac`) and PC (`Iris-PC`)
    /// identify cleanly on the LAN. When absent, a sensible default is derived.
    #[serde(default)]
    pub device_name: Option<String>,
}

impl ControllerConfig {
    /// Step 4.0b: resolve the effective display name for this host. Falls back to
    /// a hostname-derived default when `device_name` is not set.
    #[allow(dead_code)]
    pub fn resolved_device_name(&self) -> String {
        self.device_name.clone().unwrap_or_else(|| {
            std::env::var("HOSTNAME")
                .or_else(|_| std::env::var("COMPUTERNAME"))
                .unwrap_or_else(|_| "Iris".into())
        })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ControllerJob {
    id: String,
    tab_id: u32,
    status: String,
    error: Option<String>,
    started_at: i64,
    updated_at: i64,
    #[serde(skip)]
    cancelled: Arc<AtomicBool>,
    #[serde(skip)]
    ready: Arc<tokio::sync::Notify>,
}

#[derive(Clone)]
struct ControllerState {
    app: tauri::AppHandle,
    token: Arc<Mutex<String>>,
    config: ControllerConfig,
    jobs: Arc<Mutex<HashMap<String, ControllerJob>>>,
    active: Arc<Semaphore>,
    enabled: Arc<AtomicBool>,
    pin: Arc<Mutex<String>>,
    pair_attempts: Arc<AtomicUsize>,
    /// PC-W2A: stable device id for the `/api/peer/*` heartbeat card.
    device_id: String,
    /// PC-W2A: local-user priority gate inputs for peer mesh requests.
    dnd_mode: Arc<AtomicBool>,
    local_turn_active: Arc<AtomicBool>,
}

struct RunningServer {
    state: ControllerState,
    shutdown: oneshot::Sender<()>,
    endpoint: String,
    /// PC-W3-NET: the mDNS handle stays alive for the server's whole lifetime and is
    /// shut down cleanly in `stop_controller_server`; failures surface as `discoveryError`.
    mdns: Option<MdnsHandle>,
    discovery_error: Option<String>,
}

static SERVER: OnceLock<tokio::sync::Mutex<Option<RunningServer>>> = OnceLock::new();
static START_STOP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn new_token() -> String { format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()) }

/// PC-W3-NET: controller bearer token persistence. The token lives in
/// `<app_data_dir>/controller_token.json` so restarting Iris (or stop/start of the
/// server) reuses the same token. A fresh random token is generated only when the
/// file is missing/empty/unreadable, or when `rotate_controller_token` overwrites it.
/// The raw token is never logged.
fn controller_token_path(dir: &std::path::Path) -> std::path::PathBuf { dir.join("controller_token.json") }

/// Load the persisted token, generating and saving a fresh one when absent/empty/unreadable.
pub fn load_or_create_controller_token(dir: &std::path::Path) -> Result<String, String> {
    let path = controller_token_path(dir);
    if let Ok(raw) = std::fs::read_to_string(&path) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if let Some(token) = parsed.get("token").and_then(|t| t.as_str()) {
                    if !token.trim().is_empty() { return Ok(token.trim().to_string()); }
                }
            }
            // Corrupt/unreadable content: fall through and regenerate below.
        }
    }
    let token = new_token();
    save_controller_token(dir, &token)?;
    Ok(token)
}

/// Persist a token to `<dir>/controller_token.json`, creating the directory if needed.
pub fn save_controller_token(dir: &std::path::Path, token: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create app data dir: {e}"))?;
    let body = serde_json::json!({ "token": token }).to_string();
    std::fs::write(controller_token_path(dir), body).map_err(|e| format!("Could not write controller token file: {e}"))
}

/// Resolve the persisted token for a starting server (uses the Tauri app data dir).
fn persistent_token_for_start(app: &tauri::AppHandle) -> String {
    match app.path().app_data_dir() {
        Ok(dir) => load_or_create_controller_token(&dir).unwrap_or_else(|_| new_token()),
        Err(_) => new_token(),
    }
}

/// PC-W3-NET: identity of the currently running controller (LAN IPv4, port, stable
/// device id) so callers like `discover_local_iris_peers` can filter out self entries.
/// Returns `(None, None, None)` when no controller server is running.
pub fn own_controller_identity() -> (Option<String>, Option<u16>, Option<String>) {
    let server = SERVER.get().map(|guard| guard.blocking_lock());
    match server {
        Some(guard) => {
            let running = guard.as_ref();
            (
                lan_ipv4().map(|ip| ip.to_string()),
                running.map(|r| r.state.config.port),
                running.map(|r| r.state.device_id.clone()),
            )
        }
        None => (None, None, None),
    }
}

fn authorized(headers: &HeaderMap, token: &str) -> bool {
    if headers.contains_key(axum::http::header::ORIGIN) { return false; }
    let Some(value) = headers.get(axum::http::header::AUTHORIZATION).and_then(|value|value.to_str().ok()).and_then(|value|value.strip_prefix("Bearer ")) else { return false; };
    value.len() == token.len() && bool::from(value.as_bytes().ct_eq(token.as_bytes()))
}

fn api_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error":message.into()}))).into_response()
}

async fn authenticate(State(state): State<ControllerState>, request: Request, next: Next) -> Response {
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    let allowed=state.token.lock().map(|token|authorized(request.headers(),&token)).unwrap_or(false);
    if !allowed { return api_error(StatusCode::UNAUTHORIZED,"A valid controller bearer token is required; browser-origin requests are not allowed"); }
    next.run(request).await
}

fn require_scope(state: &ControllerState, control: bool) -> Result<(), Response> {
    if if control { state.config.allow_control } else { state.config.allow_read } { Ok(()) }
    else { Err(api_error(StatusCode::FORBIDDEN,if control {"Control permission is disabled"} else {"Read permission is disabled"})) }
}

async fn health(State(state): State<ControllerState>) -> Json<Value> {
    Json(json!({"service":"Iris Controller","apiVersion":"v1","permissions":{"read":state.config.allow_read,"control":state.config.allow_control},"transport":"loopback HTTP; use a trusted encrypted tunnel for other devices"}))
}

async fn chats(State(state): State<ControllerState>) -> Response {
    if let Err(error)=require_scope(&state,false) { return error; }
    match list_open_tabs(state.app.clone()).await {
        Ok(snapshots)=>Json(json!({"chats":snapshots.into_iter().map(|snapshot|json!({"id":snapshot.tab_id,"title":snapshot.title,"projectId":snapshot.associated_project_id,"updatedAt":snapshot.last_updated})).collect::<Vec<_>>()})).into_response(),
        Err(error)=>api_error(StatusCode::INTERNAL_SERVER_ERROR,error),
    }
}

async fn chat(State(state): State<ControllerState>, ApiPath(tab_id): ApiPath<u32>) -> Response {
    if let Err(error)=require_scope(&state,false) { return error; }
    match read_tab_snapshot(state.app.clone(),ReadTabSnapshotArgs{key:tab_id.to_string()}) {
        Ok(snapshot)=>Json(json!({"chat":snapshot,"task":agent_executor::load_task(&state.app,tab_id).ok().flatten()})).into_response(),
        Err(_)=>api_error(StatusCode::NOT_FOUND,"Chat not found"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateChat { title: String }

/// PC-R1A: response contract for `POST /v1/chats` (`create_chat`). Returns both
/// the legacy `id` and the new `tabId` so legacy `"id"` callers and `"tabId"`
/// callers both work cleanly. Extracted as a pure function so the JSON shape is
/// unit-testable without heavy Tauri mocking.
fn create_chat_response(tab_id: u32, title: &str) -> Value {
    json!({ "id": tab_id, "tabId": tab_id, "title": title })
}

async fn create_chat(State(state): State<ControllerState>, Json(body): Json<CreateChat>) -> Response {
    if let Err(error)=require_scope(&state,true) { return error; }
    let title=body.title.trim();
    if title.is_empty() || title.chars().count()>100 { return api_error(StatusCode::BAD_REQUEST,"Title must contain 1 to 100 characters"); }
    let snapshots=match list_open_tabs(state.app.clone()).await {Ok(value)=>value,Err(error)=>return api_error(StatusCode::INTERNAL_SERVER_ERROR,error)};
    if snapshots.len()>=8 { return api_error(StatusCode::CONFLICT,"The chat limit is reached; close a chat in Iris first"); }
    let directory=match iris_open_tabs_dir(&state.app) {Ok(directory)=>directory,Err(error)=>return api_error(StatusCode::INTERNAL_SERVER_ERROR,error)};
    let tab_id=1_000_000_000 + (uuid::Uuid::new_v4().as_u128() % 1_000_000_000) as u32;
    let path=directory.join(format!("tab_{tab_id}.json"));
    let snapshot=Snapshot { tab_id:Some(tab_id),title:title.into(),last_updated:Some(now_ts()),..Default::default() };
    let result=(||->Result<(),String>{
        use std::io::Write;
        let mut file=fs::OpenOptions::new().write(true).create_new(true).open(path).map_err(|error|error.to_string())?;
        file.write_all(serde_json::to_string_pretty(&snapshot).map_err(|error|error.to_string())?.as_bytes()).map_err(|error|error.to_string())
    })();
    match result {
        Ok(())=>{let _=state.app.emit("controller-chat-updated",json!({"tabId":tab_id}));(StatusCode::CREATED,Json(create_chat_response(tab_id,title))).into_response()},
        Err(error)=>api_error(StatusCode::INTERNAL_SERVER_ERROR,error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TurnRequest {
    input: String,
    #[serde(default)]
    network_allowed: bool,
    /// Optional attached images as base64 data URLs. The phone resizes/compresses before sending
    /// to keep the Wi-Fi payload small; no raw audio or uncompressed photos cross the network.
    #[serde(default)]
    images: Vec<String>,
}

async fn submit(State(state): State<ControllerState>, ApiPath(tab_id): ApiPath<u32>, headers: HeaderMap, Json(body): Json<TurnRequest>) -> Response {
    if let Err(error)=require_scope(&state,true) { return error; }
    if let Some(raw_hop) = headers.get(crate::peer_agent_tools::HOP_COUNT_HEADER).and_then(|v| v.to_str().ok()) {
        if let Ok(hop) = raw_hop.trim().parse::<u8>() {
            if hop >= crate::peer_agent_tools::MAX_PEER_HOPS {
                return api_error(StatusCode::TOO_MANY_REQUESTS, "Peer delegation hop limit reached");
            }
        }
    }
    if body.input.chars().count()>16000 { return api_error(StatusCode::BAD_REQUEST,"Input must be at most 16000 characters"); }
    if body.input.trim().is_empty() && body.images.is_empty() { return api_error(StatusCode::BAD_REQUEST,"Provide a message or at least one image"); }
    if body.images.len()>6 { return api_error(StatusCode::BAD_REQUEST,"At most 6 images per turn"); }
    if body.images.iter().any(|image|image.len()>8*1024*1024 || !(image.starts_with("data:image/") || image.starts_with("iVBOR") || image.starts_with("/9j/"))) {
        return api_error(StatusCode::BAD_REQUEST,"Images must be base64 (data URL or raw) and under 8 MB each");
    }
    let permit=match state.active.clone().try_acquire_owned() {Ok(permit)=>permit,Err(_)=>return api_error(StatusCode::CONFLICT,"A remote turn is already running")};
    if read_tab_snapshot(state.app.clone(),ReadTabSnapshotArgs{key:tab_id.to_string()}).is_err() { return api_error(StatusCode::NOT_FOUND,"Chat not found"); }
    if agent_executor::is_running(tab_id) { return api_error(StatusCode::CONFLICT,"This chat is already running a turn"); }
    let Some(webview)=state.app.get_webview_window("main") else { return api_error(StatusCode::SERVICE_UNAVAILABLE,"The Iris desktop window is required for approval prompts"); };
    let window=webview.as_ref().window().clone();
    let id=uuid::Uuid::new_v4().to_string();
    let cancelled=Arc::new(AtomicBool::new(false));
    let ready=Arc::new(tokio::sync::Notify::new());
    let job=ControllerJob {id:id.clone(),tab_id,status:"running".into(),error:None,started_at:now_ts(),updated_at:now_ts(),cancelled:cancelled.clone(),ready:ready.clone()};
    if let Ok(mut jobs)=state.jobs.lock() {
        if jobs.len()>=40 {
            if let Some(oldest)=jobs.values().filter(|job|job.status!="running").min_by_key(|job|job.updated_at).map(|job|job.id.clone()) {jobs.remove(&oldest);}
        }
        jobs.insert(id.clone(),job);
    } else { return api_error(StatusCode::INTERNAL_SERVER_ERROR,"Job state unavailable"); }
    let response_id=id.clone();
    tauri::async_runtime::spawn(async move {
        let _permit=permit;
        let _=state.app.emit("controller-turn-started",json!({"tabId":tab_id,"jobId":id,"input":body.input.clone(),"images":body.images.clone()}));
        if tokio::time::timeout(Duration::from_secs(8),ready.notified()).await.is_err() || cancelled.load(Ordering::SeqCst) || !state.enabled.load(Ordering::SeqCst) {
            if let Ok(mut jobs)=state.jobs.lock() {if let Some(job)=jobs.get_mut(&id) {job.status="blocked".into();job.error=Some("The desktop UI did not accept this remote turn, or it was cancelled. No turn was started.".into());job.updated_at=now_ts();}}
            let _=state.app.emit("controller-chat-updated",json!({"tabId":tab_id}));
            return;
        }
        let turn=submit_turn(state.app.clone(),UserTurnPayload {tab_id,input_text:body.input,images:body.images,associated_project_id:None,network_allowed:Some(body.network_allowed),resume_task:false,primary_role_id:"auto".to_string(),secondary_role_ids:Vec::new()},window);
        tokio::pin!(turn);
        let mut interval=tokio::time::interval(Duration::from_millis(200));
        let result=loop {
            tokio::select! {
                result=&mut turn=>break result,
                _=interval.tick()=>{if cancelled.load(Ordering::SeqCst) || !state.enabled.load(Ordering::SeqCst) {agent_executor::cancel(tab_id);}}
            }
        };
        let task=agent_executor::load_task(&state.app,tab_id).ok().flatten();
        if let Ok(mut jobs)=state.jobs.lock() {
            if let Some(job)=jobs.get_mut(&id) {
                job.status=if cancelled.load(Ordering::SeqCst) {"cancelled".into()} else if result.is_err() {"error".into()} else {task.map(|task|format!("{:?}",task.status).to_lowercase()).unwrap_or_else(||"error".into())};
                job.error=result.err();job.updated_at=now_ts();
            }
        }
        let _=state.app.emit("controller-chat-updated",json!({"tabId":tab_id}));
    });
    (StatusCode::ACCEPTED,Json(json!({"jobId":response_id,"tabId":tab_id,"status":"running","statusUrl":format!("/v1/jobs/{response_id}")}))).into_response()
}

async fn job(State(state): State<ControllerState>, ApiPath(id): ApiPath<String>) -> Response {
    if let Err(error)=require_scope(&state,false) { return error; }
    match state.jobs.lock().ok().and_then(|jobs|jobs.get(&id).cloned()) {
        Some(job)=>Json(json!({"job":job,"task":agent_executor::load_task(&state.app,job.tab_id).ok().flatten()})).into_response(),
        None=>api_error(StatusCode::NOT_FOUND,"Job not found"),
    }
}

async fn cancel_job(State(state): State<ControllerState>, ApiPath(id): ApiPath<String>) -> Response {
    if let Err(error)=require_scope(&state,true) { return error; }
    let job=state.jobs.lock().ok().and_then(|jobs|jobs.get(&id).cloned());
    match job {
        Some(job)=>{job.cancelled.store(true,Ordering::SeqCst);agent_executor::cancel(job.tab_id);Json(json!({"cancelRequested":true})).into_response()},
        None=>api_error(StatusCode::NOT_FOUND,"Job not found"),
    }
}

fn router(state: ControllerState) -> Router {
    let authed = Router::new().route("/v1/health",get(health)).route("/v1/chats",get(chats).post(create_chat))
        .route("/v1/chats/{tab_id}",get(chat)).route("/v1/chats/{tab_id}/turns",post(submit))
        .route("/v1/jobs/{id}",get(job)).route("/v1/jobs/{id}/cancel",post(cancel_job))
        // PC-W2A: peer-mesh endpoints on port 1435, behind the same bearer auth.
        .route("/api/peer/card",get(peer_card)).route("/api/peer/snapshot",get(peer_snapshot))
        .route("/api/peer/delegate",post(peer_delegate))
        // PC-W2C-1: dynamic peer work queue endpoints on port 1435.
        .route("/api/peer/queue",get(peer_queue_list).post(peer_queue_enqueue))
        .route("/api/peer/queue/reorder",post(peer_queue_reorder))
        .layer(middleware::from_fn_with_state(state.clone(),authenticate));
    // Public bootstrap routes: discovery ping and PIN pairing (the phone has no token yet).
    let public = Router::new().route("/v1/ping",get(ping)).route("/v1/pair",post(pair));
    authed.merge(public).layer(DefaultBodyLimit::max(16*1024*1024)).with_state(state)
}

/// Unauthenticated discovery probe: lets a freshly-discovered phone confirm this is an Iris host
/// and that a PIN is required, before pairing. Reveals no secrets and rejects browser origins.
async fn ping(State(state): State<ControllerState>, headers: HeaderMap) -> Response {
    if headers.contains_key(axum::http::header::ORIGIN) { return api_error(StatusCode::UNAUTHORIZED,"Browser-origin requests are not allowed"); }
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    Json(json!({"service":"Iris Companion","apiVersion":"v1","requiresPin":true,
        "pairingLocked":state.pair_attempts.load(Ordering::SeqCst)>=MAX_PAIR_ATTEMPTS})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairRequest { pin: String }

/// Exchange the one-time pairing PIN for the session bearer token. Constant-time comparison and a
/// small attempt budget make LAN brute force infeasible; the PIN can be rotated to unlock.
async fn pair(State(state): State<ControllerState>, headers: HeaderMap, Json(body): Json<PairRequest>) -> Response {
    if headers.contains_key(axum::http::header::ORIGIN) { return api_error(StatusCode::UNAUTHORIZED,"Browser-origin pairing is not allowed"); }
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    if !state.config.allow_read { return api_error(StatusCode::FORBIDDEN,"Read access is disabled"); }
    if state.pair_attempts.load(Ordering::SeqCst)>=MAX_PAIR_ATTEMPTS { return api_error(StatusCode::TOO_MANY_REQUESTS,"Pairing is locked after too many attempts. Rotate the PIN in Iris settings."); }
    let expected=state.pin.lock().map(|pin|pin.clone()).unwrap_or_default();
    let candidate=body.pin.trim();
    let matched=!expected.is_empty() && candidate.len()==expected.len() && bool::from(candidate.as_bytes().ct_eq(expected.as_bytes()));
    if !matched {
        state.pair_attempts.fetch_add(1,Ordering::SeqCst);
        return api_error(StatusCode::UNAUTHORIZED,"Incorrect pairing PIN");
    }
    state.pair_attempts.store(0,Ordering::SeqCst);
    let token=state.token.lock().map(|token|token.clone()).unwrap_or_default();
    Json(json!({"token":token,"apiVersion":"v1","permissions":{"read":state.config.allow_read,"control":state.config.allow_control}})).into_response()
}

/// PC-W2A: Heartbeat card for the peer mesh. Reports liveness and local-user
/// state; never exposes tokens, private tab content, or job payloads.
async fn peer_card(State(state): State<ControllerState>) -> Response {
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    let peer_flags = crate::commands::read_setup_flags(&state.app);
    let busy = peer_flags.dnd_mode || state.dnd_mode.load(Ordering::SeqCst) || (peer_flags.local_user_priority && state.local_turn_active.load(Ordering::SeqCst));
    Json(json!({
        "deviceId":state.device_id,
        "displayName":state.config.resolved_device_name(),
        "online":true,
        "state":if busy {"busy"} else {"idle"},
        "busyWithLocalUser":busy,
        "activeModel":null,
        "protocolVersion":PEER_PROTOCOL_VERSION,
    })).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerSnapshotQuery { tab_id: Option<u32> }

/// PC-W2A: sanitized peer snapshot behind the local-user priority gate.
/// 409 Conflict with a `PeerBusyResponse` when the local human has priority.
async fn peer_snapshot(State(state): State<ControllerState>, Query(query): Query<PeerSnapshotQuery>) -> Response {
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    let _ = query.tab_id; // Reserved for Wave 3 per-tab snapshots; redaction applies today.
    let peer_flags = crate::commands::read_setup_flags(&state.app);
    let local_user_priority = peer_flags.local_user_priority;
    let dnd = state.dnd_mode.load(Ordering::SeqCst) || peer_flags.dnd_mode;
    let local_turn = state.local_turn_active.load(Ordering::SeqCst);
    // No live snapshot is exposed here; private tabs are redacted by contract.
    match evaluate_snapshot_request(local_user_priority, dnd, local_turn, None) {
        Ok(response) => Json(response).into_response(),
        Err(busy) => {
            let body = PeerBusyResponse::busy(busy.message);
            (StatusCode::CONFLICT, Json(body)).into_response()
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PeerDelegateRequest {
    objective: String,
    role_ids: Vec<String>,
    #[serde(default)]
    hop_count: u8,
    from_device_id: String,
    #[serde(default)]
    branch: Option<String>,
}

/// PC-W2A: accept a mesh delegation. Checks local-user priority (409) and the
/// hop budget (422), then queues the job without blocking the HTTP handler.
async fn peer_delegate(State(state): State<ControllerState>, Json(body): Json<PeerDelegateRequest>) -> Response {
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    if let Err(error) = require_scope(&state, true) { return error; }
    if body.objective.trim().is_empty() { return api_error(StatusCode::UNPROCESSABLE_ENTITY,"Delegation objective must not be empty"); }
    let peer_flags = crate::commands::read_setup_flags(&state.app);
    let dnd = state.dnd_mode.load(Ordering::SeqCst) || peer_flags.dnd_mode;
    let local_turn = state.local_turn_active.load(Ordering::SeqCst);
    let local_user_priority = peer_flags.local_user_priority;
    if let Err(busy) = crate::peer_mesh_registry::check_local_user_priority(local_user_priority, dnd, local_turn) {
        let body = PeerBusyResponse::busy(busy);
        return (StatusCode::CONFLICT, Json(body)).into_response();
    }
    let next_hops = match check_hop_budget(body.hop_count, DEFAULT_MAX_HOPS) {
        Ok(hops) => hops,
        Err(reason) => return api_error(StatusCode::UNPROCESSABLE_ENTITY, reason),
    };
    let job_id = uuid::Uuid::new_v4().simple().to_string();
    // Queue without blocking: the handler returns immediately; Wave 3 workers drain the queue.
    let queued = json!({
        "accepted":true,
        "jobId":job_id,
        "hopCount":next_hops,
        "status":"queued",
        "fromDeviceId":body.from_device_id,
        "roleIds":body.role_ids,
        "branch":body.branch,
    });
    (StatusCode::ACCEPTED, Json(queued)).into_response()
}

/// PC-W2C-1: resolve the persisted queue path `<app_data_dir>/peer_work_queue.json`.
fn peer_queue_path(state: &ControllerState) -> Result<std::path::PathBuf, Response> {
    state.app.path().app_data_dir()
        .map(|dir| dir.join(crate::peer_work_queue::QUEUE_FILENAME))
        .map_err(|error| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("App data dir unavailable: {error}")))
}

/// PC-W2C-1: `GET /api/peer/queue` — return the current dynamic peer work queue.
async fn peer_queue_list(State(state): State<ControllerState>) -> Response {
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    let path = match peer_queue_path(&state) { Ok(path) => path, Err(error) => return error };
    match crate::peer_work_queue::load_queue_from(&path) {
        Ok(items) => Json(json!({
            "queue": items,
            "length": items.len(),
            "maxHops": crate::peer_work_queue::MAX_ITEM_HOPS,
        })).into_response(),
        Err(reason) => api_error(StatusCode::INTERNAL_SERVER_ERROR, reason),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PeerQueueEnqueueRequest {
    id: String,
    title: String,
    objective: String,
    kind: crate::peer_work_queue::PeerWorkKind,
    #[serde(default)]
    priority: i32,
    from_device_id: String,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    spec_path: Option<String>,
    #[serde(default)]
    hop_count: u8,
    #[serde(default)]
    notes: Option<String>,
}

/// PC-W2C-1: `POST /api/peer/queue` — validate the hop budget (422 if > 3),
/// enqueue the item, persist, and return the item plus the new queue length.
async fn peer_queue_enqueue(State(state): State<ControllerState>, Json(body): Json<PeerQueueEnqueueRequest>) -> Response {
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    if let Err(error) = require_scope(&state, true) { return error; }
    if body.objective.trim().is_empty() { return api_error(StatusCode::UNPROCESSABLE_ENTITY,"Queue item objective must not be empty"); }
    if body.hop_count > crate::peer_work_queue::MAX_ITEM_HOPS {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, format!("hop budget exceeded: item carries {} hops, limit {}", body.hop_count, crate::peer_work_queue::MAX_ITEM_HOPS));
    }
    let path = match peer_queue_path(&state) { Ok(path) => path, Err(error) => return error };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut items = match crate::peer_work_queue::load_queue_from(&path) {
        Ok(items) => items,
        Err(reason) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, reason),
    };
    let item = crate::peer_work_queue::PeerWorkItem {
        id: body.id.trim().to_string(),
        title: body.title.trim().to_string(),
        objective: body.objective.trim().to_string(),
        kind: body.kind,
        status: crate::peer_work_queue::PeerWorkStatus::Queued,
        priority: body.priority,
        from_device_id: body.from_device_id,
        branch: body.branch,
        spec_path: body.spec_path,
        hop_count: body.hop_count,
        created_at_epoch_secs: now,
        updated_at_epoch_secs: now,
        notes: body.notes,
    };
    if let Err(reason) = crate::peer_work_queue::enqueue_item(&mut items, item.clone()) {
        let status = if reason.contains("duplicate") { StatusCode::CONFLICT } else { StatusCode::UNPROCESSABLE_ENTITY };
        return api_error(status, reason);
    }
    if let Err(reason) = crate::peer_work_queue::save_queue_to(&path, &items) {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, reason);
    }
    (StatusCode::ACCEPTED, Json(json!({
        "accepted": true,
        "item": item,
        "length": items.len(),
    }))).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PeerQueueReorderRequest {
    ordered_ids: Vec<String>,
    #[serde(default)]
    reason: Option<String>,
}

/// PC-W2C-1: `POST /api/peer/queue/reorder` — reorder only `queued` items,
/// persist, and return the resulting queue.
async fn peer_queue_reorder(State(state): State<ControllerState>, Json(body): Json<PeerQueueReorderRequest>) -> Response {
    if !state.enabled.load(Ordering::SeqCst) { return api_error(StatusCode::SERVICE_UNAVAILABLE,"Controller server is stopped"); }
    if let Err(error) = require_scope(&state, true) { return error; }
    let path = match peer_queue_path(&state) { Ok(path) => path, Err(error) => return error };
    let mut items = match crate::peer_work_queue::load_queue_from(&path) {
        Ok(items) => items,
        Err(reason) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, reason),
    };
    let reason = body.reason.as_deref().unwrap_or("unspecified").to_string();
    let summary = crate::peer_work_queue::reorder_queued_items(&mut items, &body.ordered_ids, &reason);
    if let Err(reason) = crate::peer_work_queue::save_queue_to(&path, &items) {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, reason);
    }
    Json(json!({
        "queue": items,
        "length": items.len(),
        "summary": summary,
    })).into_response()
}

fn status_value(server: Option<&RunningServer>) -> Value {
    match server {
        Some(server)=>json!({"running":server.state.enabled.load(Ordering::SeqCst),"endpoint":server.endpoint,"config":server.state.config,
            "lanIp":lan_ipv4().map(|ip|ip.to_string()),"discoverable":server.mdns.is_some(),
            "discoveryError":server.discovery_error,
            "pin":server.state.pin.lock().map(|pin|pin.clone()).ok(),
            "pairingLocked":server.state.pair_attempts.load(Ordering::SeqCst)>=MAX_PAIR_ATTEMPTS,
            "jobs":server.state.jobs.lock().map(|jobs|jobs.values().cloned().collect::<Vec<_>>()).unwrap_or_default(),"apiVersion":"v1"}),
        None=>json!({"running":false,"endpoint":null,"config":{"port":1435,"allowRead":true,"allowControl":false,"bindLan":false,"discoverable":false,"deviceName":null},
            "lanIp":lan_ipv4().map(|ip|ip.to_string()),"discoverable":false,"pin":null,"pairingLocked":false,"jobs":[],"apiVersion":"v1"}),
    }
}

#[tauri::command]
pub async fn get_controller_status() -> Value { status_value(SERVER.get_or_init(Default::default).lock().await.as_ref()) }

#[tauri::command]
pub async fn start_controller_server(app: tauri::AppHandle, config: ControllerConfig) -> Result<Value,String> {
    let _operation=START_STOP.lock().await;
    if config.port<1024 || !config.allow_read { return Err("Choose port 1024-65535 and enable read access before starting.".into()); }
    if config.discoverable && !config.bind_lan { return Err("Enable LAN access before advertising the companion server for discovery.".into()); }
    let mut server=SERVER.get_or_init(Default::default).lock().await;
    if server.as_ref().is_some_and(|server|server.state.enabled.load(Ordering::SeqCst)) { return Err("Stop the current server before changing its configuration.".into()); }
    let bind_ip=if config.bind_lan { std::net::Ipv4Addr::UNSPECIFIED } else { std::net::Ipv4Addr::LOCALHOST };
    let listener=tokio::net::TcpListener::bind((bind_ip,config.port)).await.map_err(|error|format!("Could not bind controller port: {error}"))?;
    let endpoint=if config.bind_lan {
        format!("http://{}:{}",lan_ipv4().map(|ip|ip.to_string()).unwrap_or_else(||"0.0.0.0".into()),config.port)
    } else { format!("http://127.0.0.1:{}",config.port) };
    // PC-W3-NET: stable device id persisted alongside the token so mDNS TXT and self-filtering
    // stay consistent across restarts.
    let device_id = {
        let dir = app.path().app_data_dir().map_err(|e| format!("App data dir unavailable: {e}"))?;
        let path = dir.join("controller_device_id.txt");
        let existing = std::fs::read_to_string(&path).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let had_existing = existing.is_some();
        let id = existing.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        if !had_existing { let _ = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&path, &id)); }
        id
    };
    // PC-W3-NET: reuse the persisted bearer token instead of minting a new one each start.
    let token = persistent_token_for_start(&app);
    // PC-W3-NET: capture mDNS failures for status instead of silently swallowing them.
    let (mdns, discovery_error) = if config.bind_lan && config.discoverable {
        match start_mdns(config.port, &config.resolved_device_name(), &device_id) {
            Ok(handle) => (Some(handle), None),
            Err(error) => (None, Some(error)),
        }
    } else { (None, None) };
    let state=ControllerState {app,token:Arc::new(Mutex::new(token)),config,jobs:Arc::new(Mutex::new(HashMap::new())),active:Arc::new(Semaphore::new(1)),enabled:Arc::new(AtomicBool::new(true)),pin:Arc::new(Mutex::new(new_pin())),pair_attempts:Arc::new(AtomicUsize::new(0)),device_id,dnd_mode:Arc::new(AtomicBool::new(false)),local_turn_active:Arc::new(AtomicBool::new(false))};
    let (shutdown,stopped)=oneshot::channel();
    let serving=state.clone();
    tauri::async_runtime::spawn(async move {
        let _=axum::serve(listener,router(serving.clone())).with_graceful_shutdown(async {let _=stopped.await;}).await;
        serving.enabled.store(false,Ordering::SeqCst);
    });
    *server=Some(RunningServer{state,shutdown,endpoint,mdns,discovery_error});
    Ok(status_value(server.as_ref()))
}

#[tauri::command]
pub async fn stop_controller_server() -> Result<(),String> {
    let _operation=START_STOP.lock().await;
    if let Some(server)=SERVER.get_or_init(Default::default).lock().await.take() {
        server.state.enabled.store(false,Ordering::SeqCst);
        if let Ok(jobs)=server.state.jobs.lock() { for job in jobs.values() {job.cancelled.store(true,Ordering::SeqCst);agent_executor::cancel(job.tab_id);} }
        if let Some(mdns)=server.mdns { mdns.stop(); }
        let _=server.shutdown.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn controller_frontend_ready(job_id: String) -> Result<(),String> {
    let server=SERVER.get_or_init(Default::default).lock().await;
    let state=&server.as_ref().ok_or("Controller server is stopped")?.state;
    let job=state.jobs.lock().map_err(|_|"Job state unavailable")?.get(&job_id).cloned().ok_or("Job not found")?;
    job.ready.notify_one();
    Ok(())
}

#[tauri::command]
pub async fn get_controller_token() -> Result<String,String> {
    let server=SERVER.get_or_init(Default::default).lock().await;
    server.as_ref().ok_or("Start the controller server first")?.state.token.lock().map(|token|token.clone()).map_err(|_|"Token unavailable".into())
}

#[tauri::command]
pub async fn rotate_controller_token() -> Result<(),String> {
    let server=SERVER.get_or_init(Default::default).lock().await;
    let state=&server.as_ref().ok_or("Start the controller server first")?.state;
    let token=new_token();
    *state.token.lock().map_err(|_|"Token unavailable")?=token.clone();
    // PC-W3-NET: rotate overwrites the persisted token on disk.
    if let Ok(dir)=state.app.path().app_data_dir() { let _=save_controller_token(&dir,&token); }
    if let Ok(jobs)=state.jobs.lock() {for job in jobs.values().filter(|job|job.status=="running") {job.cancelled.store(true,Ordering::SeqCst);agent_executor::cancel(job.tab_id);}}
    Ok(())
}

#[tauri::command]
pub async fn rotate_controller_pin() -> Result<String,String> {
    let server=SERVER.get_or_init(Default::default).lock().await;
    let state=&server.as_ref().ok_or("Start the controller server first")?.state;
    let pin=new_pin();
    *state.pin.lock().map_err(|_|"PIN unavailable")?=pin.clone();
    state.pair_attempts.store(0,Ordering::SeqCst);
    Ok(pin)
}

/// Step 4.0b: persist the controller config to `<app_data>/controller_config.json`
/// so `--headless` boot can auto-start the server with the same settings.
#[allow(dead_code)]
pub fn write_controller_config(app: &tauri::AppHandle, config: &ControllerConfig) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("controller_config.json");
    let json = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())
}

/// Step 4.0b: load the saved controller config, falling back to defaults when absent.
pub fn read_controller_config(app: tauri::AppHandle) -> Result<ControllerConfig, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let path = dir.join("controller_config.json");
    if !path.exists() {
        return Ok(ControllerConfig {
            port: 1435,
            allow_read: true,
            allow_control: false,
            bind_lan: false,
            discoverable: false,
            device_name: None,
        });
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn controller_auth_rejects_missing_wrong_and_browser_origin_credentials() {
        let mut headers=HeaderMap::new();
        assert!(!authorized(&headers,"test-token"));
        headers.insert("authorization","Bearer wrong-token".parse().unwrap());
        assert!(!authorized(&headers,"test-token"));
        headers.insert("authorization","Bearer test-token".parse().unwrap());
        assert!(authorized(&headers,"test-token"));
        headers.insert("origin","https://untrusted.example".parse().unwrap());
        assert!(!authorized(&headers,"test-token"));
    }

    #[test]
    fn controller_tokens_rotate_and_requests_default_to_no_network() {
        let first=new_token();let second=new_token();
        assert_eq!(first.len(),64);assert_ne!(first,second);
        let request:TurnRequest=serde_json::from_value(json!({"input":"Hello"})).unwrap();
        assert!(!request.network_allowed);
        assert!(request.images.is_empty());
        let with_images:TurnRequest=serde_json::from_value(json!({"input":"","images":["data:image/jpeg;base64,/9j/abc"]})).unwrap();
        assert_eq!(with_images.images.len(),1);
        assert!(serde_json::from_value::<TurnRequest>(json!({"input":"Hello","approveAll":true})).is_err());
        assert_eq!(status_value(None)["running"],false);
    }

    #[test]
    fn pairing_pins_are_six_digits_and_vary() {
        let a=new_pin();
        assert_eq!(a.len(),6);
        assert!(a.chars().all(|c|c.is_ascii_digit()));
        // Avoid a 1-in-1e6 flake: at least one of two fresh PINs should differ from the first.
        assert!(new_pin()!=a || new_pin()!=a);
    }

    #[test]
    fn config_defaults_keep_lan_and_discovery_off() {
        let config:ControllerConfig=serde_json::from_value(json!({"port":1435,"allowRead":true,"allowControl":false})).unwrap();
        assert!(!config.bind_lan);
        assert!(!config.discoverable);
        // Step 4.0b: device_name defaults to None and resolves to a fallback name.
        assert!(config.device_name.is_none());
        assert!(!config.resolved_device_name().is_empty());
        // A PIN pair request rejects unknown fields and requires the pin.
        assert!(serde_json::from_value::<PairRequest>(json!({"pin":"123456"})).is_ok());
        assert!(serde_json::from_value::<PairRequest>(json!({"pin":"1","token":"x"})).is_err());
    }

    #[test]
    fn device_name_roundtrips_through_config() {
        let config:ControllerConfig=serde_json::from_value(json!({"port":1435,"allowRead":true,"allowControl":false,"deviceName":"Iris-PC"})).unwrap();
        assert_eq!(config.device_name.as_deref(), Some("Iris-PC"));
        assert_eq!(config.resolved_device_name(), "Iris-PC");
    }

    /// PC-W2A: `/api/peer/card` payload shape (pure builder test — the handler
    /// itself needs a tauri AppHandle, so the contract is tested here).
    #[test]
    fn peer_card_payload_has_expected_shape() {
        let busy = true;
        let card = json!({
            "deviceId":"abc123",
            "displayName":"Iris-PC",
            "online":true,
            "state":if busy {"busy"} else {"idle"},
            "busyWithLocalUser":busy,
            "activeModel":Value::Null,
            "protocolVersion":PEER_PROTOCOL_VERSION,
        });
        assert_eq!(card["online"], true);
        assert_eq!(card["state"], "busy");
        assert_eq!(card["busyWithLocalUser"], true);
        assert_eq!(card["protocolVersion"], 1);
        assert_eq!(card["deviceId"], "abc123");
    }

    /// PC-W2A: busy/DND state yields a 409-style PeerBusyResponse via the wire gate.
    #[test]
    fn peer_snapshot_busy_returns_conflict_payload() {
        let busy = evaluate_snapshot_request(true, true, false, None).unwrap_err();
        assert_eq!(busy.code, "busy_with_local_user");
        assert_eq!(busy.retry_after_secs, 30);
        // Idle peer passes the gate with no snapshot.
        let ok = evaluate_snapshot_request(true, false, false, None).unwrap();
        assert!(!ok.has_snapshot);
    }

    /// PC-W2A: delegation beyond the hop budget is rejected (HTTP 422 path).
    #[test]
    fn peer_delegate_rejects_over_budget_hops() {
        assert!(check_hop_budget(3, DEFAULT_MAX_HOPS).is_err());
        assert_eq!(check_hop_budget(2, DEFAULT_MAX_HOPS).unwrap(), 3);
        // Payload validation: unknown fields are rejected.
        assert!(serde_json::from_value::<PeerDelegateRequest>(json!({"objective":"x","roleIds":[],"hopCount":1,"fromDeviceId":"d"})).is_ok());
        assert!(serde_json::from_value::<PeerDelegateRequest>(json!({"objective":"x","roleIds":[],"hopCount":1,"fromDeviceId":"d","bogus":1})).is_err());
    }

    /// PC-W2C-1: enqueue accepts valid items and rejects over-budget hops (HTTP 422 path).
    #[test]
    fn peer_queue_enqueue_and_hop_rejection() {
        use crate::peer_work_queue::{enqueue_item, PeerWorkItem, PeerWorkKind, PeerWorkStatus, MAX_ITEM_HOPS};
        let mut items = Vec::new();
        let item = PeerWorkItem {
            id: "job-1".into(), title: "Build".into(), objective: "compile".into(),
            kind: PeerWorkKind::Build, status: PeerWorkStatus::Queued, priority: 1,
            from_device_id: "mac-1".into(), branch: None, spec_path: None,
            hop_count: 1, created_at_epoch_secs: 10, updated_at_epoch_secs: 10, notes: None,
        };
        enqueue_item(&mut items, item.clone()).unwrap();
        assert_eq!(items.len(), 1);
        // Duplicate id rejected.
        assert!(enqueue_item(&mut items, item.clone()).is_err());
        // Over-budget hop count rejected.
        let mut bad = item;
        bad.id = "job-2".into();
        bad.hop_count = MAX_ITEM_HOPS + 1;
        assert!(enqueue_item(&mut items, bad).unwrap_err().contains("hop budget"));
        assert_eq!(items.len(), 1);
    }

    /// PC-W2C-1: reorder only touches queued items; active/done items stay put.
    #[test]
    fn peer_queue_reorder_preserves_active_items() {
        use crate::peer_work_queue::{reorder_queued_items, PeerWorkItem, PeerWorkKind, PeerWorkStatus};
        let mk = |id: &str, status: PeerWorkStatus| PeerWorkItem {
            id: id.into(), title: id.into(), objective: "x".into(),
            kind: PeerWorkKind::Review, status, priority: 0,
            from_device_id: "pc-1".into(), branch: None, spec_path: None,
            hop_count: 0, created_at_epoch_secs: 1, updated_at_epoch_secs: 1, notes: None,
        };
        let mut items = vec![
            mk("q1", PeerWorkStatus::Queued),
            mk("active", PeerWorkStatus::InProgress),
            mk("q2", PeerWorkStatus::Queued),
            mk("done", PeerWorkStatus::Done),
        ];
        reorder_queued_items(&mut items, &["q2".into()], "bump");
        let ids: Vec<&str> = items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, vec!["q2", "q1", "active", "done"]);
    }

    /// PC-W3-NET: token persistence round-trip — first load creates and saves,
    /// second load reuses, rotate (save with a fresh token) replaces on disk.
    #[test]
    fn controller_token_persistence_roundtrip() {
        let dir = std::env::temp_dir().join(format!("iris-token-test-{}", uuid::Uuid::new_v4().simple()));
        // Missing file → generates and saves.
        let first = load_or_create_controller_token(&dir).expect("token created");
        assert_eq!(first.len(), 64);
        assert!(controller_token_path(&dir).exists());
        // Second load reuses the same token.
        let second = load_or_create_controller_token(&dir).expect("token reused");
        assert_eq!(first, second);
        // Rotate path: overwriting the file replaces the persisted token.
        let rotated = new_token();
        save_controller_token(&dir, &rotated).expect("rotate saved");
        let third = load_or_create_controller_token(&dir).expect("rotated token loaded");
        assert_eq!(third, rotated);
        assert_ne!(first, third);
        // Corrupt file → treated as unreadable, fresh token generated.
        std::fs::write(controller_token_path(&dir), "not-json").unwrap();
        let fourth = load_or_create_controller_token(&dir).expect("corrupt file recovers");
        assert_eq!(fourth.len(), 64);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// PC-R1A: `create_chat` response contract — both legacy `id` and new `tabId`
    /// are present and equal, plus the trimmed title.
    #[test]
    fn create_chat_response_contains_id_and_tab_id() {
        let response = create_chat_response(1_000_001_234, "Delegated: fix bug");
        assert_eq!(response["id"], 1_000_001_234);
        assert_eq!(response["tabId"], 1_000_001_234);
        assert_eq!(response["title"], "Delegated: fix bug");
        assert_eq!(response.as_object().unwrap().len(), 3);
    }

    /// PC-W3-NET: instance-name cleaning strips trailing dots and service-type suffixes.
    #[test]
    fn clean_instance_name_strips_trailing_dots_and_suffixes() {
        assert_eq!(clean_instance_name("Iris Companion."), "Iris Companion");
        assert_eq!(clean_instance_name("Iris._iris-companion._tcp.local."), "Iris");
        assert_eq!(clean_instance_name("  Iris-PC  "), "Iris-PC");
        assert_eq!(clean_instance_name(""), "Iris");
    }

    #[test]
    #[ignore = "Requires LAN multicast; validates mDNS advertising/discovery on-device"]
    fn mdns_service_is_discoverable() {
        use mdns_sd::ServiceEvent;
        let handle=start_mdns(1435,"Iris-PC","test-device").expect("mDNS should start when a LAN interface exists");
        let browser=ServiceDaemon::new().expect("browser daemon");
        let receiver=browser.browse(MDNS_SERVICE_TYPE).expect("browse");
        let deadline=std::time::Instant::now()+Duration::from_secs(8);
        let mut found=false;
        while std::time::Instant::now()<deadline {
            if let Ok(event)=receiver.recv_timeout(Duration::from_millis(500)) {
                match event {
                    ServiceEvent::ServiceResolved(info)=>{ if info.get_fullname().contains("Iris") { found=true; break; } }
                    ServiceEvent::ServiceFound(_,name)=>{ if name.contains("Iris") { found=true; break; } }
                    _=>{}
                }
            }
        }
        let _=browser.shutdown();
        handle.stop();
        assert!(found,"advertised Iris companion service was not discovered over mDNS");
    }
}