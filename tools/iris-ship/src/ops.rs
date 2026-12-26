//! Core operations: CLI parsing, safety gates, build, snapshot / rollback,
//! bundle swap, and watched launch. Pure-logic helpers are unit-tested;
//! process-spawning helpers are thin and platform-aware.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallSource {
    Local,
    Version(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sub {
    Install {
        source: InstallSource,
        wait_for_pid: Option<u32>,
        no_launch: bool,
        skip_gates: bool,
    },
    Rollback {
        no_launch: bool,
    },
    Release {
        semver: String,
        publish: bool,
        install: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed {
    pub command: Sub,
    /// Optional explicit repo root via `--repo <path>`.
    pub repo: Option<PathBuf>,
}

fn is_flag(a: &str) -> bool {
    a.starts_with("--")
}

/// Parse `iris-ship` argv (without program name).
pub fn parse_args(args: &[String]) -> Result<Parsed, String> {
    // Extract a global `--repo <path>` flag (allowed on any subcommand) and
    // hand the remaining args to the subcommand parser.
    let mut repo: Option<PathBuf> = None;
    let mut filtered: Vec<String> = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--repo" {
            let v = args
                .get(i + 1)
                .filter(|v| !is_flag(v))
                .ok_or_else(|| "--repo requires a path argument".to_string())?;
            repo = Some(PathBuf::from(v));
            i += 2;
            continue;
        }
        filtered.push(args[i].clone());
        i += 1;
    }
    let head = filtered.first().ok_or_else(|| "missing subcommand".to_string())?;
    let rest = &filtered[1..];

    match head.as_str() {
        "install" => {
            let mut source: Option<InstallSource> = None;
            let mut wait_for_pid = None;
            let mut no_launch = false;
            let mut skip_gates = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--local" => {
                        if source.is_some() {
                            return Err("install: pass either --local or --version, not both".into());
                        }
                        source = Some(InstallSource::Local);
                    }
                    "--version" => {
                        let v = rest
                            .get(i + 1)
                            .filter(|v| !is_flag(v))
                            .ok_or_else(|| "install: --version requires a tag or sha argument".to_string())?;
                        if source.is_some() {
                            return Err("install: pass either --local or --version, not both".into());
                        }
                        source = Some(InstallSource::Version(v.clone()));
                        i += 1;
                    }
                    "--wait-for-pid" => {
                        let v = rest
                            .get(i + 1)
                            .filter(|v| !is_flag(v))
                            .ok_or_else(|| "install: --wait-for-pid requires a numeric pid".to_string())?;
                        wait_for_pid = Some(
                            v.parse::<u32>()
                                .map_err(|_| format!("install: --wait-for-pid expects a number, got '{v}'"))?,
                        );
                        i += 1;
                    }
                    "--no-launch" => no_launch = true,
                    "--skip-gates" => skip_gates = true,
                    other => return Err(format!("install: unknown option '{other}'")),
                }
                i += 1;
            }
            let source = source.ok_or_else(|| "install: pass --local or --version <tag_or_sha>".to_string())?;
            Ok(Parsed {
                command: Sub::Install {
                    source,
                    wait_for_pid,
                    no_launch,
                    skip_gates,
                },
                repo,
            })
        }
        "rollback" => {
            let mut no_launch = false;
            for a in rest {
                match a.as_str() {
                    "--no-launch" => no_launch = true,
                    other => return Err(format!("rollback: unknown option '{other}'")),
                }
            }
            Ok(Parsed {
                command: Sub::Rollback { no_launch },
                repo,
            })
        }
        "release" => {
            let mut semver: Option<String> = None;
            let mut publish = false;
            let mut install = false;
            for a in rest {
                if is_flag(a) {
                    match a.as_str() {
                        "--draft" => {} // default; accepted for symmetry
                        "--publish" => publish = true,
                        "--install" => install = true,
                        other => return Err(format!("release: unknown option '{other}'")),
                    }
                } else if semver.is_none() {
                    semver = Some(a.clone());
                } else {
                    return Err(format!("release: unexpected argument '{a}'"));
                }
            }
            let semver = semver.ok_or_else(|| "release: requires a <semver> argument".to_string())?;
            if publish && !crate::release::is_valid_semver(&semver) {
                return Err(format!("release: '{semver}' is not valid semver (expected X.Y.Z)"));
            }
            Ok(Parsed {
                command: Sub::Release { semver, publish, install },
                repo,
            })
        }
        other => Err(format!("unknown subcommand '{other}'")),
    }
}

// ---------------------------------------------------------------------------
// Paths / environment
// ---------------------------------------------------------------------------

/// True when `dir` looks like the monorepo root (contains Iris-App/src-tauri).
pub fn is_repo_root(dir: &Path) -> bool {
    dir.join("Iris-App").join("src-tauri").is_dir()
}

/// Walk up from `start` until a directory containing `Iris-App/src-tauri` is
/// found. Returns None when no ancestor qualifies.
pub fn find_repo_root(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        if is_repo_root(dir) {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

/// Root of the monorepo checkout (…/Iris_for_Godot). Resolution order:
/// 1. exe-relative guess (target/{debug,release} → tools/iris-ship → root),
/// 2. walk up from the current working directory,
/// 3. fall back to cwd so downstream errors name the actual path.
pub fn repo_root() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    let exe_guess = exe
        .parent()
        .and_then(|p| p.parent()) // target/{debug,release}
        .and_then(|p| p.parent()) // tools/iris-ship
        .and_then(|p| p.parent()) // repo root
        .map(|p| p.to_path_buf());
    if let Some(r) = exe_guess.as_deref().filter(|r| is_repo_root(r)) {
        return r.to_path_buf();
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    if let Some(r) = find_repo_root(&cwd) {
        return r;
    }
    cwd
}

pub fn iris_app_dir(root: &Path) -> PathBuf {
    root.join("Iris-App")
}

pub fn ship_home() -> PathBuf {
    if let Ok(h) = std::env::var("IRIS_SHIP_HOME") {
        return PathBuf::from(h);
    }
    let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_else(|_| ".".into());
    Path::new(&home).join(".iris-ship")
}

pub fn rollback_dir() -> PathBuf {
    ship_home().join("rollback")
}

pub fn cache_dir() -> PathBuf {
    ship_home().join("cache")
}

/// Read `productName` from Iris-App/src-tauri/tauri.conf.json (tiny JSON scan,
/// no serde needed). Falls back to "iris-app".
pub fn product_name(root: &Path) -> String {
    let conf = iris_app_dir(root).join("src-tauri").join("tauri.conf.json");
    std::fs::read_to_string(conf)
        .ok()
        .and_then(|s| json_string_field(&s, "productName"))
        .unwrap_or_else(|| "iris-app".to_string())
}

/// Extract the value of a top-level `"key": "value"` string field.
pub fn json_string_field(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let idx = json.find(&needle)?;
    let colon = json[idx + needle.len()..].find(':')?;
    let after = &json[idx + needle.len() + colon + 1..];
    let q1 = after.find('"')?;
    let q2 = q1 + 1 + after[q1 + 1..].find('"')?;
    Some(after[q1 + 1..q2].to_string())
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

fn os_cmd(cmd: &str) -> &str {
    #[cfg(target_os = "windows")]
    {
        if cmd == "npm" {
            return "npm.cmd";
        }
        if cmd == "npx" {
            return "npx.cmd";
        }
    }
    cmd
}
pub fn run(cmd: &str, args: &[&str], cwd: &Path) -> Result<(), String> {
    if !cwd.is_dir() {
        return Err(format!("working directory does not exist: {}", cwd.display()));
    }
    eprintln!("  ▶ {cmd} {}", args.join(" "));
    let status = Command::new(os_cmd(cmd))
        .args(args)
        .current_dir(cwd)
        .status()
        .map_err(|e| format!("failed to spawn `{cmd}`: {e} (is it on PATH?)"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("`{cmd}` exited with {status}"))
    }
}

pub fn run_capture(cmd: &str, args: &[&str], cwd: &Path) -> Result<String, String> {
    if !cwd.is_dir() {
        return Err(format!("working directory does not exist: {}", cwd.display()));
    }
    let out = Command::new(os_cmd(cmd))
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("failed to spawn `{cmd}`: {e}"))?;
    if !out.status.success() {
        return Err(format!("`{cmd}` exited with {}", out.status));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub fn have(cmd: &str) -> bool {
    Command::new(os_cmd(cmd))
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// True when a process with this pid exists (best-effort, cross-platform).
pub fn pid_alive(pid: u32) -> bool {
    #[cfg(target_os = "macos")]
    {
        // kill -0 is a cheap existence probe.
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Path::new(&format!("/proc/{pid}")).exists()
    }
}

/// Wait up to `timeout` for `pid` to exit (Windows file-lock release).
pub fn wait_for_pid_exit(pid: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !pid_alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    false
}

/// Stop any running Iris app process (installed bundle or dev binary).
pub fn stop_iris_processes(root: &Path) {
    let name = product_name(root);
    eprintln!("  ■ stopping running Iris processes ({name})…");
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("pkill")
            .args(["-f", &format!("/Applications/{name}.app")])
            .status();
        let _ = Command::new("pkill")
            .args(["-f", &format!("target/release/{name}")])
            .status();
    }
    #[cfg(target_os = "windows")]
    {
        for exe_name in [format!("{name}.exe"), "iris-app.exe".to_string()] {
            let _ = Command::new("taskkill")
                .args(["/F", "/IM", exe_name.as_str()])
                .status();
        }
    }
    // Give the OS a beat to release file locks.
    std::thread::sleep(Duration::from_millis(750));
}

// ---------------------------------------------------------------------------
// Safety gates
// ---------------------------------------------------------------------------

/// Mandatory pre-install gates inside Iris-App/.
pub fn run_gates(root: &Path) -> Result<(), String> {
    let app = iris_app_dir(root);
    eprintln!("── safety gates ─────────────────────────────");
    run("cargo", &["test"], &app.join("src-tauri"))?;
    run("npm", &["run", "check"], &app)?;
    run("node", &["--test", "tests/frontend.test.mjs"], &app)?;
    eprintln!("── gates passed ────────────────────────────");
    Ok(())
}

/// `npm run tauri build` reusing the warm Cargo target/ cache.
pub fn build_bundle(root: &Path) -> Result<PathBuf, String> {
    let app = iris_app_dir(root);
    eprintln!("── tauri build ──────────────────────────────");
    run("npm", &["run", "tauri", "build"], &app)?;
    find_built_bundle(&app)
}

/// Locate the freshly built bundle artifact for this OS.
fn newest_by_mtime(paths: Vec<PathBuf>) -> Option<PathBuf> {
    paths.into_iter().max_by_key(|p| {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
    })
}

pub fn find_built_bundle(app_dir: &Path) -> Result<PathBuf, String> {
    let base = app_dir.join("src-tauri").join("target").join("release").join("bundle");
    #[cfg(target_os = "macos")]
    {
        let apps = list_dir_filtered(&base.join("macos"), |n| n.ends_with(".app"))?;
        if let Some(newest) = newest_by_mtime(apps) {
            return Ok(newest);
        }
        let dmgs = list_dir_filtered(&base.join("dmg"), |n| n.ends_with(".dmg"))?;
        if let Some(newest) = newest_by_mtime(dmgs) {
            return Ok(newest);
        }
        Err("no .dmg or .app found under src-tauri/target/release/bundle".into())
    }
    #[cfg(target_os = "windows")]
    {
        let nsis = list_dir_filtered(&base.join("nsis"), |n| n.ends_with(".exe"))?;
        if let Some(newest) = newest_by_mtime(nsis) {
            return Ok(newest);
        }
        let msi = list_dir_filtered(&base.join("msi"), |n| n.ends_with(".msi"))?;
        if let Some(newest) = newest_by_mtime(msi) {
            return Ok(newest);
        }
        Err("no NSIS/MSI installer found under src-tauri/target/release/bundle".into())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Err("unsupported platform for bundling".into())
    }
}

pub fn list_dir_filtered(dir: &Path, pred: impl Fn(&str) -> bool) -> Result<Vec<PathBuf>, String> {
    let rd = std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    let mut out = vec![];
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if pred(name.as_str()) {
            out.push(entry.path());
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Snapshot / rollback
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub dir: PathBuf,
    pub timestamp: u64,
}

/// Snapshot the currently installed app into ~/.iris-ship/rollback/<ts>-<sha>/.
pub fn snapshot_installed(root: &Path) -> Result<Option<Snapshot>, String> {
    let sha = git_short_sha(root).unwrap_or_else(|| "nosha".into());
    let ts = unix_now();
    let dest = rollback_dir().join(format!("{ts}-{sha}"));

    let installed = installed_app_path(root);
    let Some(src) = installed else {
        eprintln!("  (no installed app found; skipping snapshot)");
        return Ok(None);
    };

    std::fs::create_dir_all(&dest).map_err(|e| format!("cannot create {}: {e}", dest.display()))?;
    copy_tree(&src, &dest.join(src.file_name().unwrap_or_default()))
        .map_err(|e| format!("snapshot copy failed: {e}"))?;
    eprintln!("  ✓ snapshot → {}", dest.display());
    prune_snapshots(3)?;
    Ok(Some(Snapshot { dir: dest, timestamp: ts }))
}

/// Keep only the newest `keep` snapshots (by directory name timestamp prefix).
pub fn prune_snapshots(keep: usize) -> Result<(), String> {
    let dir = rollback_dir();
    let mut snaps = list_dir_filtered(&dir, |_| true)?;
    if snaps.len() <= keep {
        return Ok(());
    }
    // Sort by embedded timestamp (leading digits of dir name), newest first.
    snaps.sort_by(|a, b| snapshot_ts(b).cmp(&snapshot_ts(a)));
    for old in snaps.iter().skip(keep) {
        eprintln!("  ✂ pruning old snapshot {}", old.display());
        let _ = std::fs::remove_dir_all(old);
    }
    Ok(())
}

fn snapshot_ts(p: &Path) -> u64 {
    p.file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.split('-').next())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

/// Newest valid snapshot directory (must contain the app bundle).
pub fn newest_valid_snapshot(root: &Path) -> Result<Option<Snapshot>, String> {
    let dir = rollback_dir();
    let mut snaps = list_dir_filtered(&dir, |_| true)?;
    if snaps.is_empty() {
        return Ok(None);
    }
    snaps.sort_by(|a, b| snapshot_ts(b).cmp(&snapshot_ts(a)));
    let name = product_name(root);
    for s in snaps {
        // Valid = contains the app bundle (macOS .app or Windows install dir payload).
        let valid = if cfg!(target_os = "macos") {
            s.join(format!("{name}.app")).is_dir()
        } else {
            s.join(format!("{name}.exe")).is_file() || s.join("app").is_dir()
        };
        if valid {
            let ts = snapshot_ts(&s);
            return Ok(Some(Snapshot { dir: s, timestamp: ts }));
        }
    }
    Ok(None)
}

/// Restore the newest valid snapshot over the installed app.
pub fn restore_snapshot(root: &Path) -> Result<(), String> {
    let snap = newest_valid_snapshot(root)?
        .ok_or_else(|| "no valid snapshot in ~/.iris-ship/rollback/".to_string())?;
    stop_iris_processes(root);
    let name = product_name(root);
    #[cfg(target_os = "macos")]
    {
        let src = snap.dir.join(format!("{name}.app"));
        let dest = PathBuf::from("/Applications").join(format!("{name}.app"));
        if src.is_dir() {
            let _ = std::fs::remove_dir_all(&dest);
            copy_tree(&src, &dest).map_err(|e| format!("rollback copy failed: {e}"))?;
        } else {
            return Err(format!("snapshot {} missing {name}.app", snap.dir.display()));
        }
    }
    #[cfg(target_os = "windows")]
    {
        let dest = windows_install_dir(&name);
        copy_tree(&snap.dir, &dest).map_err(|e| e.to_string())?;
    }
    eprintln!("  ✓ rolled back from {}", snap.dir.display());
    Ok(())
}

// ---------------------------------------------------------------------------
// Install pipeline
// ---------------------------------------------------------------------------

pub fn installed_app_path(root: &Path) -> Option<PathBuf> {
    let name = product_name(root);
    #[cfg(target_os = "macos")]
    {
        let p = PathBuf::from("/Applications").join(format!("{name}.app"));
        p.is_dir().then_some(p)
    }
    #[cfg(target_os = "windows")]
    {
        let p = windows_install_dir(&name);
        p.is_dir().then_some(p)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

#[cfg(target_os = "windows")]
fn windows_install_dir(name: &str) -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(|l| PathBuf::from(l).join(name))
        .unwrap_or_else(|_| PathBuf::from(".").join(name))
}

/// Swap a freshly built bundle into the installed location.
pub fn swap_bundle(root: &Path, bundle: &Path) -> Result<(), String> {
    stop_iris_processes(root);
    let name = product_name(root);
    #[cfg(target_os = "macos")]
    {
        let (app_src, mounted_mp) = if bundle.extension().map(|e| e == "dmg").unwrap_or(false) {
            let (src, mp) = mount_dmg_to_temp(bundle, &name)?;
            (src, Some(mp))
        } else if bundle.extension().map(|e| e == "app").unwrap_or(false) {
            (Some(bundle.to_path_buf()), None)
        } else {
            return Err(format!("unsupported macOS bundle: {}", bundle.display()));
        };
        let copy_res = match app_src {
            Some(src) => {
                let dest = PathBuf::from("/Applications").join(format!("{name}.app"));
                let _ = std::fs::remove_dir_all(&dest);
                copy_tree(&src, &dest)
                    .map_err(|e| format!("swap copy failed: {e}"))
                    .map(|_| dest)
            }
            None => Err("could not locate .app inside dmg".into()),
        };
        if let Some(mp) = mounted_mp {
            let _ = Command::new("hdiutil")
                .args(["detach", &mp.to_string_lossy(), "-quiet"])
                .status();
            let _ = std::fs::remove_dir(&mp);
        }
        let dest = copy_res?;
        refresh_macos_icon_cache(&dest);
    }
    #[cfg(target_os = "windows")]
    {
        let dest = windows_install_dir(&name);
        if bundle.extension().map(|e| e == "exe").unwrap_or(false) {
            // NSIS silent install
            let status = Command::new(bundle)
                .args(["/S"])
                .status()
                .map_err(|e| format!("NSIS silent install failed: {e}"))?;
            if !status.success() {
                return Err(format!("NSIS installer exited with {status}"));
            }
        } else {
            // MSI: msiexec quiet over existing install dir
            let status = Command::new("msiexec")
                .args(["/x", &dest.join("installer.msi").to_string_lossy(), "/quiet"])
                .status();
            if status.map(|s| !s.success()).unwrap_or(true) {
                // Fallback: copy payload directly
                std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
                copy_tree(bundle.parent().unwrap_or(bundle), &dest).map_err(|e| e.to_string())?;
            }
        }
    }
    eprintln!("  ✓ bundle swapped into place");
    Ok(())
}

/// Best-effort macOS icon-cache refresh after swapping an installed .app:
/// `touch` the bundle and force LaunchServices to re-register it. Never fatal.
#[cfg(target_os = "macos")]
pub fn refresh_macos_icon_cache(bundle: &Path) {
    let lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    if let Err(e) = touch_bundle(bundle) {
        eprintln!("  ⚠ icon refresh: touch failed: {e}");
    }
    if Path::new(lsregister).exists() {
        match Command::new(lsregister).args(["-f", &bundle.to_string_lossy()]).status() {
            Ok(status) if status.success() => eprintln!("  ✓ LaunchServices re-registered {}", bundle.display()),
            Ok(status) => eprintln!("  ⚠ lsregister exited with {status} (non-fatal)"),
            Err(e) => eprintln!("  ⚠ lsregister unavailable: {e} (non-fatal)"),
        }
    } else {
        eprintln!("  ⚠ lsregister not found at {lsregister} (non-fatal)");
    }
}

/// Update the bundle's mtime so LaunchServices/Dock treat it as changed.
#[cfg(target_os = "macos")]
fn touch_bundle(bundle: &Path) -> std::io::Result<()> {
    let now = SystemTime::now();
    let times = std::fs::FileTimes::new().set_modified(now).set_accessed(now);
    std::fs::set_times(bundle, times)
}

#[cfg(target_os = "macos")]
fn mount_dmg_to_temp(dmg: &Path, name: &str) -> Result<(Option<PathBuf>, PathBuf), String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mount_point = std::env::temp_dir().join(format!("iris-ship-dmg-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&mount_point).map_err(|e| e.to_string())?;
    let out = Command::new("hdiutil")
        .args([
            "attach",
            "-nobrowse",
            "-quiet",
            "-mountpoint",
            &mount_point.to_string_lossy(),
            &dmg.to_string_lossy(),
        ])
        .output()
        .map_err(|e| {
            let _ = std::fs::remove_dir(&mount_point);
            e.to_string()
        })?;
    if !out.status.success() {
        let _ = std::fs::remove_dir(&mount_point);
        return Err("hdiutil attach failed".into());
    }
    let app = mount_point.join(format!("{name}.app"));
    Ok((app.is_dir().then_some(app), mount_point))
}

/// Launch detached, watch for `watch` seconds, auto-rollback on immediate crash.
pub fn launch_and_watch(root: &Path, watch: Duration) -> Result<(), String> {
    let name = product_name(root);
    #[cfg(target_os = "macos")]
    let exe = [
        PathBuf::from("/Applications").join(format!("{name}.app")).join("Contents/MacOS").join(&name),
        PathBuf::from("/Applications").join(format!("{name}.app")).join("Contents/MacOS").join("iris-app"),
    ]
    .into_iter()
    .find(|p| p.is_file())
    .unwrap_or_else(|| PathBuf::from("/Applications").join(format!("{name}.app")).join("Contents/MacOS").join("iris-app"));
    #[cfg(target_os = "windows")]
    let exe = [
        windows_install_dir(&name).join(format!("{name}.exe")),
        windows_install_dir(&name).join("iris-app.exe"),
    ]
    .into_iter()
    .find(|p| p.is_file())
    .unwrap_or_else(|| windows_install_dir(&name).join("iris-app.exe"));

    if !exe.is_file() {
        return Err(format!("installed executable not found: {}", exe.display()));
    }

    eprintln!("  ▶ launching {} (watching {}s)…", exe.display(), watch.as_secs());
    let child = Command::new(&exe)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("launch failed: {e}"))?;
    let pid = child.id();
    drop(child);

    std::thread::sleep(watch);
    if pid_alive(pid) {
        eprintln!("  ✓ Iris is running (pid {pid}) after {}s watch", watch.as_secs());
        Ok(())
    } else {
        eprintln!("  ✗ Iris crashed within {}s — rolling back", watch.as_secs());
        restore_snapshot(root)?;
        if !crate::ops::is_no_launch_pending() {
            let _ = launch_and_watch(root, watch);
        }
        Err("new build crashed on launch; rolled back to previous snapshot".into())
    }
}

// The launch-watch path needs to know whether the user asked for --no-launch
// *after* a rollback relaunch attempt; we thread it via a thread-local so the
// signature stays simple.
thread_local! {
    static NO_LAUNCH_PENDING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn set_no_launch_pending(v: bool) {
    NO_LAUNCH_PENDING.with(|c| c.set(v));
}

pub fn is_no_launch_pending() -> bool {
    NO_LAUNCH_PENDING.with(|c| c.get())
}

// ---------------------------------------------------------------------------
// Version install (cache / gh download / worktree build)
// ---------------------------------------------------------------------------

pub fn install_version(root: &Path, version: &str, no_launch: bool) -> Result<(), String> {
    let cached = cache_dir().join(sanitize(version));
    let bundle = if cached.join("BUNDLE.path").is_file() {
        eprintln!("  ✓ cache hit: {}", cached.display());
        std::fs::read_to_string(cached.join("BUNDLE.path"))
            .map(|p| PathBuf::from(p.trim()))
            .map_err(|e| e.to_string())?
    } else {
        std::fs::create_dir_all(&cached).map_err(|e| e.to_string())?;
        let built = if version.starts_with('v') && have("gh") {
            download_release_bundle(version, &cached)?
        } else {
            build_worktree_bundle(root, version, &cached)?
        };
        std::fs::write(cached.join("BUNDLE.path"), built.to_string_lossy().as_bytes())
            .map_err(|e| e.to_string())?;
        built
    };

    if !bundle.is_file() {
        return Err(format!("cached bundle missing: {}", bundle.display()));
    }
    snapshot_installed(root)?;
    swap_bundle(root, &bundle)?;
    set_no_launch_pending(no_launch);
    if !no_launch {
        launch_and_watch(root, Duration::from_secs(5))?;
    }
    Ok(())
}

/// `gh release download <tag>` into the cache dir; returns the bundle path.
fn download_release_bundle(tag: &str, dest: &Path) -> Result<PathBuf, String> {
    eprintln!("  ▶ gh release download {tag}");
    run("gh", &["release", "download", tag, "--dir", &dest.to_string_lossy()], &repo_root())?;
    let ext = if cfg!(target_os = "macos") { "dmg" } else { "exe" };
    list_dir_filtered(dest, |n| n.ends_with(&format!(".{ext}")))?
        .into_iter()
        .next()
        .ok_or_else(|| format!("gh download produced no .{ext} in {}", dest.display()))
}

/// Build <version> in a temporary git worktree (never mutates current checkout).
fn build_worktree_bundle(root: &Path, version: &str, cache: &Path) -> Result<PathBuf, String> {
    let wt = cache.join("worktree");
    let _ = std::fs::remove_dir_all(&wt);
    eprintln!("  ▶ git worktree add {version}");
    run("git", &["worktree", "add", "--detach", &wt.to_string_lossy(), version], root)?;
    let result = (|| {
        run("npm", &["ci"], &wt.join("Iris-App"))?;
        run("npm", &["run", "tauri", "build"], &wt.join("Iris-App"))?;
        find_built_bundle(&wt.join("Iris-App"))
    })();
    let _ = run("git", &["worktree", "remove", "--force", &wt.to_string_lossy()], root);
    result
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

pub fn git_short_sha(root: &Path) -> Option<String> {
    run_capture("git", &["rev-parse", "--short", "HEAD"], root).ok()
}

pub fn git_status_clean(root: &Path) -> bool {
    run_capture("git", &["status", "--porcelain"], root)
        .map(|s| s.is_empty())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

pub fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn sanitize(s: &str) -> String {
    s.chars().map(|c| if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }).collect()
}

/// Recursive copy of a file or directory tree.
pub fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    let md = std::fs::metadata(src)?;
    if md.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_tree(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, dst)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Subcommand entrypoints
// ---------------------------------------------------------------------------

pub fn cmd_install(p: &Parsed) -> Result<(), String> {
    let root = p.repo.clone().unwrap_or_else(repo_root);
    match &p.command {
        Sub::Install { source: InstallSource::Local, wait_for_pid, no_launch, skip_gates } => {
            if !skip_gates {
                run_gates(&root)?;
            }
            let bundle = build_bundle(&root)?;
            if let Some(pid) = wait_for_pid {
                eprintln!("  ⏳ waiting up to 20s for pid {pid} to exit…");
                if !wait_for_pid_exit(*pid, Duration::from_secs(20)) {
                    eprintln!("  ⚠ pid {pid} still alive after 20s; continuing anyway");
                }
            }
            snapshot_installed(&root)?;
            swap_bundle(&root, &bundle)?;
            set_no_launch_pending(*no_launch);
            if !no_launch {
                launch_and_watch(&root, Duration::from_secs(5))?;
            }
            Ok(())
        }
        Sub::Install { source: InstallSource::Version(v), no_launch, .. } => {
            install_version(&root, v, *no_launch)
        }
        _ => Err("cmd_install: wrong command".into()),
    }
}

pub fn cmd_rollback(p: &Parsed) -> Result<(), String> {
    let root = p.repo.clone().unwrap_or_else(repo_root);
    let no_launch = matches!(&p.command, Sub::Rollback { no_launch } if *no_launch);
    restore_snapshot(&root)?;
    set_no_launch_pending(no_launch);
    if !no_launch {
        launch_and_watch(&root, Duration::from_secs(5))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    // ---- CLI flag parsing ----

    #[test]
    fn parse_install_local_minimal() {
        let p = parse_args(&args(&["install", "--local"])).unwrap();
        assert_eq!(
            p.command,
            Sub::Install { source: InstallSource::Local, wait_for_pid: None, no_launch: false, skip_gates: false }
        );
    }

    #[test]
    fn parse_install_local_all_flags() {
        let p = parse_args(&args(&["install", "--local", "--wait-for-pid", "4242", "--no-launch", "--skip-gates"])).unwrap();
        assert_eq!(
            p.command,
            Sub::Install { source: InstallSource::Local, wait_for_pid: Some(4242), no_launch: true, skip_gates: true }
        );
    }

    #[test]
    fn parse_install_version_tag() {
        let p = parse_args(&args(&["install", "--version", "v0.3.5", "--no-launch"])).unwrap();
        assert!(matches!(
            &p.command,
            Sub::Install { source: InstallSource::Version(v), no_launch: true, .. } if v == "v0.3.5"
        ));
    }

    #[test]
    fn parse_install_version_sha() {
        let p = parse_args(&args(&["install", "--version", "f999065"])).unwrap();
        assert!(matches!(&p.command, Sub::Install { source: InstallSource::Version(v), .. } if v == "f999065"));
    }

    #[test]
    fn parse_rollback() {
        let p = parse_args(&args(&["rollback"])).unwrap();
        assert_eq!(p.command, Sub::Rollback { no_launch: false });
        let p = parse_args(&args(&["rollback", "--no-launch"])).unwrap();
        assert_eq!(p.command, Sub::Rollback { no_launch: true });
    }

    #[test]
    fn parse_rejects_bad_input() {
        assert!(parse_args(&args(&[])).is_err());
        assert!(parse_args(&args(&["install"])).is_err()); // no source
        assert!(parse_args(&args(&["install", "--local", "--version", "v1.0.0"])).is_err()); // both
        assert!(parse_args(&args(&["install", "--version"])).is_err()); // missing value
        assert!(parse_args(&args(&["install", "--local", "--wait-for-pid", "abc"])).is_err()); // non-numeric
        assert!(parse_args(&args(&["bogus"])).is_err());
        assert!(parse_args(&args(&["rollback", "--wat"])).is_err());
    }

    // ---- --repo flag & repo-root walk-up ----

    #[test]
    fn parse_repo_flag_attaches_to_parsed() {
        let p = parse_args(&args(&["install", "--local", "--repo", "/tmp/some/repo"])).unwrap();
        assert_eq!(p.repo, Some(PathBuf::from("/tmp/some/repo")));
        assert!(matches!(p.command, Sub::Install { source: InstallSource::Local, .. }));
        let p = parse_args(&args(&["--repo", "/tmp/r", "rollback"])).unwrap();
        assert_eq!(p.repo, Some(PathBuf::from("/tmp/r")));
        assert_eq!(p.command, Sub::Rollback { no_launch: false });
    }

    #[test]
    fn parse_repo_flag_requires_value() {
        assert!(parse_args(&args(&["install", "--local", "--repo"])).is_err());
        assert!(parse_args(&args(&["install", "--local", "--repo", "--no-launch"])).is_err());
    }

    #[test]
    fn find_repo_root_walks_up_until_src_tauri() {
        let tmp = std::env::temp_dir().join(format!("iris-ship-test-root-{}", unix_now()));
        let deep = tmp.join("tools").join("iris-ship");
        std::fs::create_dir_all(tmp.join("Iris-App").join("src-tauri")).unwrap();
        std::fs::create_dir_all(&deep).unwrap();
        // From a deep subdir, walk-up must find the root with Iris-App/src-tauri.
        assert_eq!(find_repo_root(&deep), Some(tmp.clone()));
        // From the root itself it is found immediately.
        assert_eq!(find_repo_root(&tmp), Some(tmp.clone()));
        // A directory tree without the marker returns None.
        let other = std::env::temp_dir().join(format!("iris-ship-test-noroot-{}", unix_now()));
        std::fs::create_dir_all(other.join("a").join("b")).unwrap();
        assert_eq!(find_repo_root(&other.join("a").join("b")), None);
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&other);
    }

    // ---- missing-cwd error reporting ----

    #[test]
    fn run_reports_missing_cwd_clearly() {
        let missing = std::env::temp_dir().join(format!("iris-ship-test-missing-{}", unix_now()));
        let err = run("echo", &["hi"], &missing).unwrap_err();
        assert!(err.contains("working directory does not exist"), "unexpected error: {err}");
        assert!(err.contains(missing.to_string_lossy().as_ref()));
        // run_capture must report the same way instead of a spawn error.
        let err = run_capture("echo", &["hi"], &missing).unwrap_err();
        assert!(err.contains("working directory does not exist"), "unexpected error: {err}");
    }

    // ---- json_string_field ----

    #[test]
    fn extracts_product_name() {
        let json = r#"{ "productName": "iris-app", "version": "1.0.0" }"#;
        assert_eq!(json_string_field(json, "productName").unwrap(), "iris-app");
        assert_eq!(json_string_field(json, "nope"), None);
    }

    // ---- sanitize ----

    #[test]
    fn sanitize_replaces_unsafe_chars() {
        assert_eq!(sanitize("v0.3.5-alpha.0"), "v0.3.5-alpha.0");
        assert_eq!(sanitize("feature/foo bar"), "feature_foo_bar");
    }

    // ---- rollback pruning (keeps newest 3) ----

    #[test]
    fn prune_keeps_newest_three() {
        let tmp = std::env::temp_dir().join(format!("iris-ship-test-prune-{}", unix_now()));
        std::fs::create_dir_all(tmp.join("rollback")).unwrap();
        // Fake snapshots with timestamp-prefixed names
        for ts in [1000u64, 2000, 3000, 4000, 5000] {
            std::fs::create_dir_all(tmp.join("rollback").join(format!("{ts}-abc1234"))).unwrap();
        }
        // Point ship_home at tmp via env var
        std::env::set_var("IRIS_SHIP_HOME", &tmp);
        prune_snapshots(3).unwrap();
        let remaining = list_dir_filtered(&tmp.join("rollback"), |_| true).unwrap();
        assert_eq!(remaining.len(), 3, "expected 3 snapshots, got {}", remaining.len());
        let names: Vec<String> = remaining.iter().map(|p| p.file_name().unwrap().to_string_lossy().to_string()).collect();
        assert!(names.contains(&"5000-abc1234".into()));
        assert!(names.contains(&"4000-abc1234".into()));
        assert!(names.contains(&"3000-abc1234".into()));
        assert!(!names.contains(&"2000-abc1234".into()));
        assert!(!names.contains(&"1000-abc1234".into()));
        std::env::remove_var("IRIS_SHIP_HOME");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn prune_noop_when_fewer_than_keep() {
        let tmp = std::env::temp_dir().join(format!("iris-ship-test-prune2-{}", unix_now()));
        std::fs::create_dir_all(tmp.join("rollback").join("1000-aaa")).unwrap();
        std::env::set_var("IRIS_SHIP_HOME", &tmp);
        prune_snapshots(3).unwrap();
        let remaining = list_dir_filtered(&tmp.join("rollback"), |_| true).unwrap();
        assert_eq!(remaining.len(), 1);
        std::env::remove_var("IRIS_SHIP_HOME");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    // ---- copy_tree ----

    #[test]
    fn copy_tree_duplicates_structure() {
        let tmp = std::env::temp_dir().join(format!("iris-ship-test-copy-{}", unix_now()));
        let src = tmp.join("src");
        std::fs::create_dir_all(src.join("nested/deep")).unwrap();
        std::fs::write(src.join("a.txt"), "hello").unwrap();
        std::fs::write(src.join("nested/deep/b.txt"), "world").unwrap();
        let dst = tmp.join("dst");
        copy_tree(&src, &dst).unwrap();
        assert_eq!(std::fs::read_to_string(dst.join("a.txt")).unwrap(), "hello");
        assert_eq!(std::fs::read_to_string(dst.join("nested/deep/b.txt")).unwrap(), "world");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
