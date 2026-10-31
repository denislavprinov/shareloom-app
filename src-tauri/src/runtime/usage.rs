//! Per-loom request and token counters for the current UTC day, persisted at `<app_data>/usage.json`.

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use super::types::DayUsage;
use super::utc_day;

/// Each loom's counters for the last UTC day it counted anything; an older day reads as zero.
pub struct UsageBook {
    path: PathBuf,
    looms: BTreeMap<String, DayUsage>,
}

impl UsageBook {
    /// The book at `path`; a missing or unreadable file starts empty.
    pub fn load(path: PathBuf) -> UsageBook {
        let looms = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                log::warn!("usage book {}: {e}; starting empty", path.display());
                BTreeMap::new()
            }),
            Err(e) if e.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => {
                log::warn!("usage book {}: {e}; starting empty", path.display());
                BTreeMap::new()
            }
        };
        UsageBook { path, looms }
    }

    /// A request this machine sent for `loom`.
    pub fn record_made(&mut self, loom: &str, now: SystemTime) {
        self.today(loom, now).requests_made += 1;
    }

    /// A request this machine answered for `loom`, with the tokens it generated.
    pub fn record_served(&mut self, loom: &str, tokens: u64, now: SystemTime) {
        let usage = self.today(loom, now);
        usage.requests_served += 1;
        usage.tokens_served += tokens;
    }

    /// `loom`'s counters for the UTC day of `now`.
    pub fn day_usage(&self, loom: &str, now: SystemTime) -> DayUsage {
        let day = day_of(now);
        match self.looms.get(loom) {
            Some(usage) if usage.day == day => usage.clone(),
            _ => zero(day),
        }
    }

    /// Writes the book atomically: a temp file next to it, then a rename.
    pub fn flush(&self) -> io::Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let json = serde_json::to_vec_pretty(&self.looms).map_err(io::Error::other)?;
        let mut tmp = self.path.clone().into_os_string();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        std::fs::write(&tmp, json)?;
        std::fs::rename(&tmp, &self.path)
    }

    /// `loom`'s counters for the day of `now`, reset when the stored day is another.
    fn today(&mut self, loom: &str, now: SystemTime) -> &mut DayUsage {
        let day = day_of(now);
        let usage = self
            .looms
            .entry(loom.to_owned())
            .or_insert_with(|| zero(day.clone()));
        if usage.day != day {
            *usage = zero(day);
        }
        usage
    }
}

/// The UTC day of `now`; a time before the epoch counts as the epoch's day.
fn day_of(now: SystemTime) -> String {
    utc_day(now.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs()))
}

fn zero(day: String) -> DayUsage {
    DayUsage {
        day,
        requests_served: 0,
        tokens_served: 0,
        requests_made: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    const LOOM: &str = "LM-7K2Q-9XWD";
    const OTHER: &str = "LM-3MPA-4RTV";

    /// 2026-10-30T00:00:00Z.
    const OCT_30: u64 = 1_793_318_400;

    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs)
    }

    fn usage(day: &str, served: u64, tokens: u64, made: u64) -> DayUsage {
        DayUsage {
            day: day.into(),
            requests_served: served,
            tokens_served: tokens,
            requests_made: made,
        }
    }

    fn book() -> (tempfile::TempDir, UsageBook) {
        let dir = tempfile::tempdir().unwrap();
        let book = UsageBook::load(dir.path().join("usage.json"));
        (dir, book)
    }

    #[test]
    fn counters_reset_at_utc_midnight() {
        let (_dir, mut book) = book();
        let before = at(OCT_30 - 1);
        book.record_made(LOOM, before);
        book.record_made(LOOM, before);
        book.record_served(LOOM, 120, before);
        assert_eq!(book.day_usage(LOOM, before), usage("2026-10-29", 1, 120, 2));

        let midnight = at(OCT_30);
        assert_eq!(
            book.day_usage(LOOM, midnight),
            usage("2026-10-30", 0, 0, 0),
            "a new UTC day starts at zero"
        );
        book.record_served(LOOM, 7, midnight);
        assert_eq!(book.day_usage(LOOM, midnight), usage("2026-10-30", 1, 7, 0));
        assert_eq!(
            book.day_usage(OTHER, midnight),
            usage("2026-10-30", 0, 0, 0),
            "each loom counts apart"
        );
    }

    #[test]
    fn usage_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage.json");
        let now = at(OCT_30 + 3_600);
        {
            let mut book = UsageBook::load(path.clone());
            book.record_made(LOOM, now);
            book.record_served(LOOM, 42, now);
            book.record_made(OTHER, now);
            book.flush().unwrap();
        }
        let book = UsageBook::load(path.clone());
        assert_eq!(book.day_usage(LOOM, now), usage("2026-10-30", 1, 42, 1));
        assert_eq!(book.day_usage(OTHER, now), usage("2026-10-30", 0, 0, 1));
        assert_eq!(
            book.day_usage(LOOM, at(OCT_30 + 86_400)),
            usage("2026-10-31", 0, 0, 0),
            "restarted on the next day"
        );

        std::fs::write(&path, b"{ not json").unwrap();
        let book = UsageBook::load(path);
        assert_eq!(
            book.day_usage(LOOM, now),
            usage("2026-10-30", 0, 0, 0),
            "an unreadable file starts empty"
        );
    }

    #[test]
    fn day_string_is_utc_yyyy_mm_dd() {
        let (_dir, book) = book();
        // 23:30 UTC is already the next day east of UTC; the day stays UTC's.
        assert_eq!(book.day_usage(LOOM, at(OCT_30 + 84_600)).day, "2026-10-30");
        assert_eq!(book.day_usage(LOOM, at(0)).day, "1970-01-01");
        assert_eq!(
            book.day_usage(LOOM, UNIX_EPOCH - Duration::from_secs(1))
                .day,
            "1970-01-01",
            "before the epoch clamps"
        );
        let day = book.day_usage(LOOM, SystemTime::now()).day;
        let parts: Vec<&str> = day.split('-').collect();
        assert_eq!(
            parts.iter().map(|p| p.len()).collect::<Vec<_>>(),
            [4, 2, 2],
            "{day}"
        );
        assert!(day.chars().all(|c| c.is_ascii_digit() || c == '-'), "{day}");
    }
}
