#![allow(dead_code)]

//! PC-19: Standalone peer-mesh backoff policy helper.
//!
//! Pure, deterministic helpers for pacing peer-mesh retries after failures.
//! No I/O, no clocks read internally — callers pass `now_epoch_secs` so every
//! function is unit-testable and side-effect free.

/// Policy controlling how retry delay escalates as consecutive failures pile up.
#[derive(Debug, Clone, PartialEq)]
pub struct PeerBackoffPolicy {
    /// Delay (seconds) applied after the first failure.
    pub base_secs: u64,
    /// Hard cap (seconds) on any single backoff delay.
    pub max_secs: u64,
    /// Failure count at which escalation saturates (failures beyond this still
    /// incur `max_secs` cooldown, but the counter stops growing past this cap).
    pub max_failures: u32,
}

impl PeerBackoffPolicy {
    /// Sensible default: 5s base, doubling, capped at 5 minutes, saturating at 8 failures.
    pub fn default_policy() -> Self {
        Self {
            base_secs: 5,
            max_secs: 300,
            max_failures: 8,
        }
    }
}

/// Mutable backoff bookkeeping for one peer/endpoint.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct PeerBackoffState {
    /// Consecutive failures recorded since the last success (clamped to policy cap).
    pub consecutive_failures: u32,
    /// Last error code observed (e.g. `"busy_with_local_user"`), if any.
    pub last_error_code: Option<String>,
    /// Epoch seconds until which the peer is considered cooling down (0 = none).
    pub cooldown_until_epoch_secs: u64,
}

/// Compute the backoff delay (seconds) that *would* apply for a given failure
/// count: `base_secs * 2^(failures - 1)`, clamped to `[base_secs, max_secs]`.
/// `failures == 0` yields `0`.
pub fn next_backoff_secs(failures: u32, policy: &PeerBackoffPolicy) -> u64 {
    if failures == 0 {
        return 0;
    }
    // Saturating shift so huge failure counts can't overflow the exponent.
    let exponent = (failures - 1).min(63);
    let delay = policy
        .base_secs
        .saturating_mul(1u64 << exponent)
        .min(policy.max_secs.max(policy.base_secs));
    delay.max(policy.base_secs)
}

/// Record a failure: increments the failure counter (clamped to
/// `policy.max_failures`), stores `error_code`, and sets the cooldown deadline
/// to `now_epoch_secs + next_backoff_secs(...)` with bounded clamping.
pub fn record_failure(
    state: &mut PeerBackoffState,
    policy: &PeerBackoffPolicy,
    error_code: Option<&str>,
    now_epoch_secs: u64,
) {
    state.consecutive_failures = state
        .consecutive_failures
        .saturating_add(1)
        .min(policy.max_failures.max(1));
    state.last_error_code = error_code.map(|s| s.to_string());
    let delay = next_backoff_secs(state.consecutive_failures, policy);
    state.cooldown_until_epoch_secs = now_epoch_secs.saturating_add(delay);
}

/// Record a success: resets the failure counter, clears the error code, and
/// clears any active cooldown.
pub fn record_success(state: &mut PeerBackoffState) {
    state.consecutive_failures = 0;
    state.last_error_code = None;
    state.cooldown_until_epoch_secs = 0;
}

/// True while `now_epoch_secs` is strictly before the cooldown deadline.
pub fn is_in_cooldown(state: &PeerBackoffState, now_epoch_secs: u64) -> bool {
    state.cooldown_until_epoch_secs > now_epoch_secs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> PeerBackoffPolicy {
        PeerBackoffPolicy {
            base_secs: 5,
            max_secs: 60,
            max_failures: 4,
        }
    }

    #[test]
    fn failure_escalation_doubles_delay() {
        let p = policy();
        let mut s = PeerBackoffState::default();
        record_failure(&mut s, &p, Some("busy_with_local_user"), 1000);
        assert_eq!(s.consecutive_failures, 1);
        assert_eq!(s.cooldown_until_epoch_secs, 1005); // base 5s
        assert_eq!(s.last_error_code.as_deref(), Some("busy_with_local_user"));

        record_failure(&mut s, &p, None, 1005);
        assert_eq!(s.consecutive_failures, 2);
        assert_eq!(s.cooldown_until_epoch_secs, 1015); // 5 * 2^1 = 10s

        record_failure(&mut s, &p, None, 1015);
        assert_eq!(s.consecutive_failures, 3);
        assert_eq!(s.cooldown_until_epoch_secs, 1035); // 5 * 2^2 = 20s
    }

    #[test]
    fn cap_enforcement_on_delay_and_failures() {
        let p = policy();
        let mut s = PeerBackoffState::default();
        for i in 0..10 {
            record_failure(&mut s, &p, None, 10_000 + i as u64);
        }
        // Failure counter saturates at max_failures = 4.
        assert_eq!(s.consecutive_failures, 4);
        // Delay saturates at max_secs = 60 (5 * 2^3 = 40 -> 4th failure gives 40,
        // but counter clamped at 4 so exponent is 3 => 40s; verify via helper).
        assert_eq!(next_backoff_secs(4, &p), 40);
        assert_eq!(next_backoff_secs(5, &p), 60); // clamped to max_secs
        assert_eq!(next_backoff_secs(100, &p), 60); // no overflow
        assert_eq!(next_backoff_secs(0, &p), 0);
        // Cooldown is anchored to the LAST failure (now = 10_009), delay stays 40s
        // because the failure counter is clamped at max_failures = 4.
        assert_eq!(s.cooldown_until_epoch_secs, 10_009 + 40);
    }

    #[test]
    fn cooldown_window_checks() {
        let p = policy();
        let mut s = PeerBackoffState::default();
        assert!(!is_in_cooldown(&s, 0)); // fresh state never cools down
        record_failure(&mut s, &p, Some("unreachable"), 500);
        assert!(is_in_cooldown(&s, 500)); // exactly at deadline start
        assert!(is_in_cooldown(&s, 504));
        assert!(!is_in_cooldown(&s, 505)); // deadline reached
        assert!(!is_in_cooldown(&s, 9999));
    }

    #[test]
    fn success_resets_everything() {
        let p = policy();
        let mut s = PeerBackoffState::default();
        record_failure(&mut s, &p, Some("busy_with_local_user"), 100);
        record_failure(&mut s, &p, Some("busy_with_local_user"), 110);
        assert_eq!(s.consecutive_failures, 2);
        assert!(is_in_cooldown(&s, 110));

        record_success(&mut s);
        assert_eq!(s.consecutive_failures, 0);
        assert!(s.last_error_code.is_none());
        assert_eq!(s.cooldown_until_epoch_secs, 0);
        assert!(!is_in_cooldown(&s, 0));
        assert!(!is_in_cooldown(&s, u64::MAX));
    }

    #[test]
    fn default_policy_bounds() {
        let p = PeerBackoffPolicy::default_policy();
        assert_eq!(next_backoff_secs(0, &p), 0);
        assert_eq!(next_backoff_secs(1, &p), 5);
        assert_eq!(next_backoff_secs(u32::MAX, &p), 300); // clamped, no overflow
    }
}