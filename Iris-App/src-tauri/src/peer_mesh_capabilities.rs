#![allow(dead_code)]

//! PC-22: Standalone peer-mesh Phase C/E capability compatibility helpers.
//!
//! Describes what a paired peer machine can and cannot do (vision critique,
//! project map, verify gate, detached capture, context budget) and provides
//! pure gating/summarization logic for delegation decisions. No I/O, no
//! clocks — every function is deterministic and unit-testable.

use serde::{Deserialize, Serialize};

/// Capability flags advertised by a paired peer machine.
///
/// Serialized as camelCase so the frontend can consume the badge/capability
/// payload directly.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerCapabilityFlags {
    /// Peer can contribute project-map context (Phase C: `project_map`).
    pub supports_project_map: bool,
    /// Peer can run vision critique passes (Phase C: `vision_critique`).
    pub supports_vision_critique: bool,
    /// Peer can run the verify gate (Phase C/E: `verify_gate`).
    pub supports_verify_gate: bool,
    /// Peer supports detached / out-of-process screenshot capture.
    pub supports_detached_capture: bool,
    /// Maximum context window advertised by the peer, in tokens.
    pub max_context_tokens: u32,
}

impl PeerCapabilityFlags {
    /// A conservative baseline peer with no advertised capabilities.
    pub fn minimal() -> Self {
        Self {
            supports_project_map: false,
            supports_vision_critique: false,
            supports_verify_gate: false,
            supports_detached_capture: false,
            max_context_tokens: 0,
        }
    }

    /// A fully capable peer used in tests and optimistic defaults.
    pub fn full() -> Self {
        Self {
            supports_project_map: true,
            supports_vision_critique: true,
            supports_verify_gate: true,
            supports_detached_capture: true,
            max_context_tokens: 128_000,
        }
    }
}

/// Gate: can visual QA work be delegated to this peer?
///
/// Checks, in order:
/// 1. `supports_vision_critique` — the peer must be able to critique visuals.
/// 2. `supports_detached_capture` — when the caller requires detached
///    screenshot capture, the peer must support it.
///
/// Returns `Ok(())` when every requirement is met, otherwise a stable
/// `&'static str` error code suitable for logging/metrics.
pub fn can_delegate_visual_qa(
    caps: &PeerCapabilityFlags,
    requires_detached_capture: bool,
) -> Result<(), &'static str> {
    if !caps.supports_vision_critique {
        return Err("missing_vision_critique");
    }
    if requires_detached_capture && !caps.supports_detached_capture {
        return Err("detached_capture_unsupported");
    }
    Ok(())
}

/// Concise badge labels for the active capabilities of a peer.
///
/// Order is stable: `project_map`, `vision_critique`, `verify_gate`,
/// `detached_capture`. Used by the UI to render capability chips.
pub fn summarize_capability_badges(caps: &PeerCapabilityFlags) -> Vec<&'static str> {
    let mut badges: Vec<&'static str> = Vec::with_capacity(4);
    if caps.supports_project_map {
        badges.push("project_map");
    }
    if caps.supports_vision_critique {
        badges.push("vision_critique");
    }
    if caps.supports_verify_gate {
        badges.push("verify_gate");
    }
    if caps.supports_detached_capture {
        badges.push("detached_capture");
    }
    badges
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visual_qa_ok_when_capabilities_present() {
        let caps = PeerCapabilityFlags::full();
        assert_eq!(can_delegate_visual_qa(&caps, false), Ok(()));
        assert_eq!(can_delegate_visual_qa(&caps, true), Ok(()));
    }

    #[test]
    fn visual_qa_requires_vision_critique() {
        let mut caps = PeerCapabilityFlags::full();
        caps.supports_vision_critique = false;
        // Vision critique is checked first, even when capture is not required.
        assert_eq!(
            can_delegate_visual_qa(&caps, false),
            Err("missing_vision_critique")
        );
        assert_eq!(
            can_delegate_visual_qa(&caps, true),
            Err("missing_vision_critique")
        );
    }

    #[test]
    fn visual_qa_requires_detached_capture_when_asked() {
        let mut caps = PeerCapabilityFlags::full();
        caps.supports_detached_capture = false;
        // Capture is optional unless the caller requires it.
        assert_eq!(can_delegate_visual_qa(&caps, false), Ok(()));
        assert_eq!(
            can_delegate_visual_qa(&caps, true),
            Err("detached_capture_unsupported")
        );
    }

    #[test]
    fn minimal_peer_fails_visual_qa_gate() {
        let caps = PeerCapabilityFlags::minimal();
        assert_eq!(
            can_delegate_visual_qa(&caps, false),
            Err("missing_vision_critique")
        );
    }

    #[test]
    fn badge_summary_lists_active_capabilities_in_stable_order() {
        let caps = PeerCapabilityFlags::full();
        assert_eq!(
            summarize_capability_badges(&caps),
            vec!["project_map", "vision_critique", "verify_gate", "detached_capture"]
        );
    }

    #[test]
    fn badge_summary_empty_for_minimal_peer() {
        let caps = PeerCapabilityFlags::minimal();
        assert!(summarize_capability_badges(&caps).is_empty());
    }

    #[test]
    fn badge_summary_partial_capabilities() {
        let caps = PeerCapabilityFlags {
            supports_project_map: true,
            supports_vision_critique: false,
            supports_verify_gate: true,
            supports_detached_capture: false,
            max_context_tokens: 32_000,
        };
        assert_eq!(
            summarize_capability_badges(&caps),
            vec!["project_map", "verify_gate"]
        );
    }

    #[test]
    fn serde_round_trip_uses_camel_case() {
        let caps = PeerCapabilityFlags::full();
        let json = serde_json::to_string(&caps).expect("serialize");
        assert!(json.contains("\"supportsProjectMap\":true"));
        assert!(json.contains("\"maxContextTokens\":128000"));
        let back: PeerCapabilityFlags = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, caps);
    }
}