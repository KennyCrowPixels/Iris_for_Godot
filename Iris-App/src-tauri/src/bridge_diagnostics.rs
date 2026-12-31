#![allow(dead_code)]

//! PC-18: Standalone bridge diagnostics helpers.
//!
//! Classifies MCP bridge / screenshot-capture failures into actionable
//! [`BridgeHealthStatus`] variants and normalizes `res://` project paths for
//! cross-platform checks. Pure logic only — no I/O, no secrets.

/// Health classification for an MCP bridge or capture backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeHealthStatus {
    /// Bridge responded normally.
    Healthy,
    /// Stdio bridge configured without a command (`"MCP command is required for stdio connections"`).
    MissingStdioCommand,
    /// Detached / out-of-process screenshot capture is unsupported on this host.
    DetachedCaptureUnsupported,
    /// Bridge process could not be reached at all.
    Unreachable,
}

impl BridgeHealthStatus {
    /// Concise, user-facing hint for this status.
    pub fn user_hint(&self) -> &'static str {
        match self {
            BridgeHealthStatus::Healthy => "Bridge is healthy.",
            BridgeHealthStatus::MissingStdioCommand => {
                "This stdio MCP bridge needs a command. Set the command field in the bridge config."
            }
            BridgeHealthStatus::DetachedCaptureUnsupported => {
                "Detached screenshot capture is not supported here. Run the target app inside the desktop session, or use an in-process capture bridge."
            }
            BridgeHealthStatus::Unreachable => {
                "Could not reach the bridge. Check that the bridge process is running and the port/stdio path is correct."
            }
        }
    }
}

/// Classify a raw bridge/capture error string into a [`BridgeHealthStatus`].
///
/// Detection order matters: stdio-command errors win over capture errors,
/// which win over generic unreachable failures.
pub fn classify_bridge_error(err_text: &str) -> BridgeHealthStatus {
    let lower = err_text.to_lowercase();

    // Explicit stdio configuration failure.
    if lower.contains("mcp command is required for stdio connections") {
        return BridgeHealthStatus::MissingStdioCommand;
    }

    // Detached / out-of-process screenshot capture failures.
    let mentions_detached = lower.contains("detached") || lower.contains("out-of-process");
    let mentions_capture =
        lower.contains("screenshot") || lower.contains("capture") || lower.contains("screen capture");
    if mentions_detached && mentions_capture {
        return BridgeHealthStatus::DetachedCaptureUnsupported;
    }
    if lower.contains("capture is not supported") || lower.contains("screenshot unsupported") {
        return BridgeHealthStatus::DetachedCaptureUnsupported;
    }

    // Connection-level failures.
    if lower.contains("connection refused")
        || lower.contains("broken pipe")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("unreachable")
        || lower.contains("not running")
        || lower.contains("no process")
    {
        return BridgeHealthStatus::Unreachable;
    }

    // Anything else we cannot attribute: treat the bridge as unreachable so
    // callers still surface a hint rather than silently claiming health.
    BridgeHealthStatus::Unreachable
}

/// Normalize a `res://`-style project path for cross-platform comparison.
///
/// - Strips a leading `res://` (or `res:`) prefix.
/// - Converts Windows backslashes to forward slashes.
/// - Collapses duplicate slashes and trims surrounding whitespace and a
///   trailing slash.
///
/// Returns an empty string for empty/whitespace-only input.
pub fn normalize_res_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    // Strip res:// or res: prefix (case-insensitive scheme).
    let without_scheme = if trimmed.len() >= 6 && trimmed[..6].eq_ignore_ascii_case("res://") {
        &trimmed[6..]
    } else if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("res:/") {
        &trimmed[4..]
    } else {
        trimmed
    };

    // Unify separators.
    let unified = without_scheme.replace('\\', "/");

    // Collapse runs of '/' into one and drop leading/trailing slashes.
    let mut collapsed = String::with_capacity(unified.len());
    let mut prev_slash = false;
    for ch in unified.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
            }
            prev_slash = true;
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    while collapsed.ends_with('/') {
        collapsed.pop();
    }

    collapsed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_missing_stdio_command() {
        assert_eq!(
            classify_bridge_error("MCP command is required for stdio connections"),
            BridgeHealthStatus::MissingStdioCommand
        );
        // Case-insensitive match.
        assert_eq!(
            classify_bridge_error("Error: mcp command is required for stdio connections"),
            BridgeHealthStatus::MissingStdioCommand
        );
    }

    #[test]
    fn classify_detached_capture() {
        assert_eq!(
            classify_bridge_error("detached screenshot capture failed: out-of-process window not found"),
            BridgeHealthStatus::DetachedCaptureUnsupported
        );
        assert_eq!(
            classify_bridge_error("screen capture is not supported in this session"),
            BridgeHealthStatus::DetachedCaptureUnsupported
        );
    }

    #[test]
    fn classify_unreachable_variants() {
        assert_eq!(
            classify_bridge_error("connection refused on 127.0.0.1:9222"),
            BridgeHealthStatus::Unreachable
        );
        assert_eq!(
            classify_bridge_error("bridge timed out after 5000ms"),
            BridgeHealthStatus::Unreachable
        );
        // Unknown errors fall back to Unreachable so a hint is still shown.
        assert_eq!(
            classify_bridge_error("something weird happened"),
            BridgeHealthStatus::Unreachable
        );
    }

    #[test]
    fn healthy_has_hint() {
        assert_eq!(BridgeHealthStatus::Healthy.user_hint(), "Bridge is healthy.");
    }

    #[test]
    fn hints_are_non_empty_for_all_variants() {
        let variants = [
            BridgeHealthStatus::Healthy,
            BridgeHealthStatus::MissingStdioCommand,
            BridgeHealthStatus::DetachedCaptureUnsupported,
            BridgeHealthStatus::Unreachable,
        ];
        for v in variants {
            assert!(!v.user_hint().is_empty());
        }
    }

    #[test]
    fn normalize_strips_res_prefix() {
        assert_eq!(normalize_res_path("res://scenes/main.tscn"), "scenes/main.tscn");
        assert_eq!(normalize_res_path("RES://Scenes/Main.tscn"), "Scenes/Main.tscn");
    }

    #[test]
    fn normalize_unifies_backslashes() {
        assert_eq!(normalize_res_path("res://scenes\\main.tscn"), "scenes/main.tscn");
        assert_eq!(normalize_res_path(r"scenes\sub\main.tscn"), "scenes/sub/main.tscn");
    }

    #[test]
    fn normalize_collapses_and_trims() {
        assert_eq!(normalize_res_path("res://scenes//main///tscn"), "scenes/main/tscn");
        assert_eq!(normalize_res_path("  res://scenes/main.tscn/  "), "scenes/main.tscn");
        assert_eq!(normalize_res_path(""), "");
        assert_eq!(normalize_res_path("   "), "");
    }
}