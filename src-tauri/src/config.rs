//! Settings the core reads from the environment or the build.

const DEFAULT_RELAY_URL: &str = "https://relay.shareloom.app";

/// The Shareloom relay's base URL, without a trailing `/`: `SHARELOOM_RELAY_URL` at runtime, else the
/// same key at build time (forwarded by `build.rs`), else `https://relay.shareloom.app`.
pub fn relay_base_url() -> String {
    relay_base_url_from(
        std::env::var("SHARELOOM_RELAY_URL").ok(),
        option_env!("SHARELOOM_RELAY_URL"),
    )
}

/// The first non-empty value wins.
fn relay_base_url_from(runtime: Option<String>, compiled: Option<&str>) -> String {
    runtime
        .as_deref()
        .into_iter()
        .chain(compiled)
        .find(|url| !url.is_empty())
        .unwrap_or(DEFAULT_RELAY_URL)
        .trim_end_matches('/')
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_url_precedence() {
        assert_eq!(
            relay_base_url_from(Some("http://x/".into()), Some("https://y")),
            "http://x"
        );
        assert_eq!(relay_base_url_from(None, Some("https://y")), "https://y");
        assert_eq!(
            relay_base_url_from(Some(String::new()), None),
            "https://relay.shareloom.app"
        );
    }
}
