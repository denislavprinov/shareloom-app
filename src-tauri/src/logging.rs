//! The app log's per-target levels and size. iroh's INFO spans with fields (`poll_send`, one per packet)
//! log under the same targets as its debug events, so `iroh` stays at Warn and the app logs what it needs
//! itself. `iroh::_events` is span-free and has no per-packet record, so it stays at Debug: address kinds,
//! hole-punching rounds with their candidates, and path changes. Portmapper's spans have no fields, so they
//! go to `tracing::span` (off) while its `debug!` events stay. fern's `level_for` matches a target exactly,
//! then each parent module.

use log::LevelFilter;
use tauri_plugin_log::fern;

/// The whole level table, on top of the default `Info`.
pub const LEVELS: &[(&str, LevelFilter)] = &[
    ("iroh", LevelFilter::Warn),
    ("iroh::_events", LevelFilter::Debug),
    ("noq", LevelFilter::Warn),
    ("noq_proto", LevelFilter::Warn),
    ("noq_udp", LevelFilter::Warn),
    ("netwatch", LevelFilter::Warn),
    ("portmapper", LevelFilter::Debug),
    ("tracing::span", LevelFilter::Off),
    ("tracing::span::active", LevelFilter::Off),
];

/// Rotation stays `KeepOne`, so the file starts over at this size.
pub const LOG_MAX_FILE_SIZE: u128 = 4 * 1024 * 1024;

/// Applies `LEVELS` to any dispatch.
pub fn apply_levels(dispatch: fern::Dispatch) -> fern::Dispatch {
    LEVELS
        .iter()
        .fold(dispatch, |d, &(target, level)| d.level_for(target, level))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels_drop_iroh_spans_and_keep_portmapper_and_app_records() {
        let (_, logger) = apply_levels(
            fern::Dispatch::new()
                .level(log::LevelFilter::Info)
                .chain(fern::Output::writer(Box::new(std::io::sink()), "\n")),
        )
        .into_log();
        let enabled = |target: &str, level: log::Level| {
            logger.enabled(&log::Metadata::builder().target(target).level(level).build())
        };
        assert!(
            !enabled("iroh::socket::transports", log::Level::Info),
            "poll_send spans"
        );
        assert!(!enabled(
            "iroh::socket::remote_map::remote_state",
            log::Level::Info
        ));
        assert!(enabled(
            "iroh::socket::remote_map::remote_state",
            log::Level::Warn
        ));
        assert!(
            !enabled("tracing::span", log::Level::Info),
            "span close records"
        );
        assert!(!enabled("tracing::span::active", log::Level::Trace));
        assert!(
            enabled("portmapper::current_mapping", log::Level::Debug),
            "new port mapping"
        );
        assert!(enabled(
            "shareloom_app_lib::runtime::transport",
            log::Level::Info
        ));
        assert!(!enabled(
            "shareloom_app_lib::runtime::transport",
            log::Level::Debug
        ));
    }

    #[test]
    fn levels_keep_irohs_event_records_and_nothing_else_of_its_debug() {
        let (_, logger) = apply_levels(
            fern::Dispatch::new()
                .level(log::LevelFilter::Info)
                .chain(fern::Output::writer(Box::new(std::io::sink()), "\n")),
        )
        .into_log();
        let enabled = |target: &str, level: log::Level| {
            logger.enabled(&log::Metadata::builder().target(target).level(level).build())
        };
        for target in [
            "iroh::_events::qnt::init",
            "iroh::_events::direct_addrs",
            "iroh::_events::path::open",
            "iroh::_events::path::abandoned",
        ] {
            assert!(enabled(target, log::Level::Debug), "{target}");
            assert!(!enabled(target, log::Level::Trace), "{target}");
        }
        assert!(!enabled(
            "iroh::socket::remote_map::remote_state",
            log::Level::Debug
        ));
        assert!(
            !enabled("iroh::socket::transports", log::Level::Info),
            "poll_send spans"
        );
    }
}
