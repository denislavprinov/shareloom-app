//! Whether a loom may run now: its manual pause, its run-when setting, this machine's power and
//! input-idle state, and the room left under this machine's memory limit.

use std::collections::HashSet;
use std::time::Duration;

use super::types::{RunWhen, reasons};

/// Run-when idle starts after this long without input ("After 5 minutes without input").
pub const IDLE_AFTER_SECS: u64 = 300;
/// How often the supervisor samples the power and idle state.
pub const SAMPLE_EVERY: Duration = Duration::from_secs(15);
/// How long a pausing loom keeps its process for the requests already in flight.
pub const DRAIN_SECS: u64 = 30;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PowerState {
    /// `Some(true)` when any battery discharges, `Some(false)` when none does, `None` without a
    /// battery (a desktop, treated as plugged in) or when the OS can't tell.
    pub on_battery: Option<bool>,
    /// Seconds since the last input event, `None` when the OS can't tell.
    pub idle_secs: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    Run,
    /// `reason` is the status's short reason; `None` for a manual pause.
    Pause {
        reason: Option<&'static str>,
    },
}

pub fn decide(paused: bool, run_when: RunWhen, power: &PowerState) -> Gate {
    if paused {
        return Gate::Pause { reason: None };
    }
    let pause = |reason| Gate::Pause {
        reason: Some(reason),
    };
    match run_when {
        RunWhen::Always => Gate::Run,
        RunWhen::PluggedIn if power.on_battery == Some(true) => pause(reasons::ON_BATTERY),
        RunWhen::PluggedIn => Gate::Run,
        RunWhen::Idle => match power.idle_secs {
            Some(secs) if secs >= IDLE_AFTER_SECS => Gate::Run,
            Some(_) => pause(reasons::IN_USE),
            None => pause(reasons::NO_IDLE),
        },
    }
}

/// A GB amount in tenths, the unit the limit is compared in: float sums drift past an exact limit.
pub fn tenths(gb: f64) -> u64 {
    (gb * 10.0).round() as u64
}

/// Which of `wants` (loom ID, GB) fit under `limit_gb`: the looms in `admitted` first, so what runs
/// keeps running, then by loom ID. A loom that doesn't fit doesn't stop a smaller one after it, and an
/// ID only in `admitted` counts for nothing.
pub fn admit(
    limit_gb: f64,
    admitted: &HashSet<String>,
    wants: &[(String, f64)],
) -> HashSet<String> {
    let limit = tenths(limit_gb);
    let mut order: Vec<&(String, f64)> = wants.iter().collect();
    order.sort_by_key(|&(id, _)| (!admitted.contains(id), id.as_str()));
    let mut used = 0u64;
    let mut fits = HashSet::new();
    for (id, gb) in order {
        let total = used.saturating_add(tenths(*gb));
        if total <= limit {
            used = total;
            fits.insert(id.clone());
        }
    }
    fits
}

/// `sample` makes system calls: call it off the async threads (`spawn_blocking`).
pub trait PowerProbe: Send + Sync {
    fn sample(&self) -> PowerState;
}

/// The OS's batteries (`starship-battery`) and input-idle time (`user-idle`).
pub struct SystemPower;

impl PowerProbe for SystemPower {
    fn sample(&self) -> PowerState {
        PowerState {
            on_battery: on_battery(),
            idle_secs: idle_secs(),
        }
    }
}

fn on_battery() -> Option<bool> {
    let batteries = starship_battery::Manager::new().ok()?.batteries().ok()?;
    let mut any = false;
    for battery in batteries.flatten() {
        if battery.state() == starship_battery::State::Discharging {
            return Some(true);
        }
        any = true;
    }
    any.then_some(false)
}

fn idle_secs() -> Option<u64> {
    // user-idle's x11 backend never null-checks `XOpenDisplay`: without a display it segfaults
    // instead of returning `Err` (headless Linux, Wayland without XWayland).
    #[cfg(target_os = "linux")]
    if std::env::var_os("DISPLAY").is_none_or(|d| d.is_empty()) {
        return None;
    }
    user_idle::UserIdle::get_time()
        .ok()
        .map(|idle| idle.as_seconds())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(on_battery: Option<bool>, idle_secs: Option<u64>) -> PowerState {
        PowerState {
            on_battery,
            idle_secs,
        }
    }

    #[test]
    #[rustfmt::skip]
    fn decide_table() {
        assert_eq!(decide(true,  RunWhen::Always,    &p(None, None)),          Gate::Pause { reason: None });
        assert_eq!(decide(false, RunWhen::Always,    &p(Some(true), Some(0))), Gate::Run);
        assert_eq!(decide(false, RunWhen::PluggedIn, &p(Some(true), None)),    Gate::Pause { reason: Some("On battery") });
        assert_eq!(decide(false, RunWhen::PluggedIn, &p(Some(false), None)),   Gate::Run);
        assert_eq!(decide(false, RunWhen::PluggedIn, &p(None, None)),          Gate::Run);
        assert_eq!(decide(false, RunWhen::Idle,      &p(None, Some(299))),     Gate::Pause { reason: Some("In use") });
        assert_eq!(decide(false, RunWhen::Idle,      &p(None, Some(300))),     Gate::Run);
        assert_eq!(decide(false, RunWhen::Idle,      &p(None, None)),          Gate::Pause { reason: Some("Can't tell when idle here") });
    }

    fn ids(list: &[&str]) -> HashSet<String> {
        list.iter().map(|id| (*id).to_owned()).collect()
    }

    fn wants(list: &[(&str, f64)]) -> Vec<(String, f64)> {
        list.iter()
            .map(|(id, gb)| ((*id).to_owned(), *gb))
            .collect()
    }

    #[test]
    fn admit_keeps_running_looms_first() {
        // B runs, so it keeps its place although A sorts first.
        assert_eq!(
            admit(20.0, &ids(&["B"]), &wants(&[("A", 16.0), ("B", 16.0)])),
            ids(&["B"])
        );
        // Nothing runs: by loom ID, whatever order they came in.
        assert_eq!(
            admit(20.0, &ids(&[]), &wants(&[("B", 16.0), ("A", 16.0)])),
            ids(&["A"])
        );
    }

    #[test]
    fn admit_is_exact_at_the_limit() {
        assert_eq!(
            admit(20.0, &ids(&[]), &wants(&[("A", 13.6), ("B", 6.4)])),
            ids(&["A", "B"])
        );
        assert_eq!(
            admit(19.9, &ids(&[]), &wants(&[("A", 13.6), ("B", 6.4)])),
            ids(&["A"])
        );
        // In floats, 0.1 + 0.2 is past 0.3.
        assert_eq!(
            admit(0.3, &ids(&[]), &wants(&[("A", 0.1), ("B", 0.2)])),
            ids(&["A", "B"])
        );
    }

    #[test]
    fn admit_lone_loom_over_the_limit_waits() {
        // A person's amount above the limit waits with nothing to pause, running or not.
        assert_eq!(admit(14.0, &ids(&[]), &wants(&[("A", 16.0)])), ids(&[]));
        assert_eq!(admit(14.0, &ids(&["A"]), &wants(&[("A", 16.0)])), ids(&[]));
        // A legacy config recovers when its stamp lands.
        assert_eq!(admit(14.0, &ids(&[]), &wants(&[("A", 12.0)])), ids(&["A"]));
    }

    #[test]
    fn admit_lets_a_smaller_loom_past_one_that_doesnt_fit() {
        assert_eq!(
            admit(14.0, &ids(&[]), &wants(&[("A", 16.0), ("B", 7.3)])),
            ids(&["B"])
        );
    }

    #[test]
    fn admit_counts_nothing_for_an_id_only_in_admitted() {
        assert_eq!(
            admit(16.0, &ids(&["GONE"]), &wants(&[("A", 16.0)])),
            ids(&["A"])
        );
    }

    #[test]
    fn system_power_never_panics() {
        let power = SystemPower.sample();
        let no_display = std::env::var_os("DISPLAY").is_none_or(|d| d.is_empty());
        if cfg!(target_os = "linux") && no_display {
            assert_eq!(power.idle_secs, None);
        }
    }
}
