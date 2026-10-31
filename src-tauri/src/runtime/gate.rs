//! Whether a loom may run now: its manual pause, its run-when setting, and this machine's power and
//! input-idle state.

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

    #[test]
    fn system_power_never_panics() {
        let power = SystemPower.sample();
        let no_display = std::env::var_os("DISPLAY").is_none_or(|d| d.is_empty());
        if cfg!(target_os = "linux") && no_display {
            assert_eq!(power.idle_secs, None);
        }
    }
}
