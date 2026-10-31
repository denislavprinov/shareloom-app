//! The iroh relay (plain HTTP behind Caddy) and QUIC address discovery (UDP, Caddy's certificate).
use std::net::SocketAddr;
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::Context as _;
use iroh_relay::server::{
    ClientRateLimit, DEFAULT_CERT_RELOAD_INTERVAL, QuicConfig, RelayConfig, Server, ServerConfig,
    reloading_resolver,
};
use tokio::task::JoinHandle;

pub const DEFAULT_CLIENT_RX_BPS: u32 = 2_097_152;
const CERT_POLL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IrohSettings {
    pub http_bind: SocketAddr,
    pub quic_bind: SocketAddr,
    pub cert: Option<(PathBuf, PathBuf)>,
    pub client_rx_bytes_per_second: u32,
}

/// Reads the settings; an unparsable value stops the process at startup, naming the variable.
pub fn settings_from(get: impl Fn(&str) -> Option<String>) -> IrohSettings {
    let addr = |key: &str, default: &str| -> SocketAddr {
        let v = get(key).unwrap_or_else(|| default.to_string());
        v.parse()
            .unwrap_or_else(|_| panic!("{key} must be host:port, got {v:?}"))
    };
    let cert = match (get("IROH_QUIC_CERT"), get("IROH_QUIC_KEY")) {
        (Some(c), Some(k)) if !c.is_empty() && !k.is_empty() => {
            Some((PathBuf::from(c), PathBuf::from(k)))
        }
        _ => None,
    };
    let client_rx_bytes_per_second = get("IROH_CLIENT_RX_BPS").map_or(DEFAULT_CLIENT_RX_BPS, |v| {
        v.parse()
            .unwrap_or_else(|_| panic!("IROH_CLIENT_RX_BPS must be a u32, got {v:?}"))
    });
    IrohSettings {
        http_bind: addr("IROH_RELAY_BIND", "127.0.0.1:3340"),
        quic_bind: addr("IROH_QUIC_BIND", "[::]:7842"),
        cert,
        client_rx_bytes_per_second,
    }
}

// The config structs are #[non_exhaustive]: no struct literal or `..Default::default()` is
// possible, so they are filled field by field.
pub async fn spawn_relay_http(s: &IrohSettings) -> anyhow::Result<Server> {
    let mut relay = RelayConfig::new(s.http_bind); // no TLS: Caddy terminates it
    relay.limits.client_rx =
        NonZeroU32::new(s.client_rx_bytes_per_second).map(ClientRateLimit::new);
    let mut config = ServerConfig::default();
    config.relay = Some(relay);
    Ok(Server::spawn(config).await?)
}

pub async fn spawn_qad(s: &IrohSettings) -> anyhow::Result<Server> {
    let (cert, key) = s
        .cert
        .clone()
        .context("QAD needs IROH_QUIC_CERT and IROH_QUIC_KEY")?;
    let provider = iroh_relay::tls::default_provider();
    let resolver = reloading_resolver(&provider, cert, key, DEFAULT_CERT_RELOAD_INTERVAL)
        .await
        .context("loading the QAD certificate")?;
    let tls = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_cert_resolver(resolver); // iroh-relay sets the ALPN itself
    let mut quic = QuicConfig::new(s.quic_bind);
    quic.server_config = Some(tls);
    let mut config = ServerConfig::default();
    config.quic = Some(quic);
    Ok(Server::spawn(config).await?)
}

pub fn qad_when_cert_ready(s: IrohSettings) -> JoinHandle<()> {
    tokio::spawn(async move {
        let Some((cert, key)) = s.cert.clone() else {
            eprintln!(
                "QAD (QUIC address discovery) off: IROH_QUIC_CERT and IROH_QUIC_KEY are not both set"
            );
            return;
        };
        loop {
            // Opening shows permission errors, which `Path::exists` would hide.
            match std::fs::File::open(&cert).and_then(|_| std::fs::File::open(&key)) {
                Ok(_) => match spawn_qad(&s).await {
                    Ok(mut server) => {
                        eprintln!(
                            "QAD (QUIC address discovery) listening on {:?}",
                            server.quic_addr()
                        );
                        let _ = server.join().await; // keeps the server alive; aborting the task stops it
                        return;
                    }
                    Err(err) => eprintln!("QAD not started: {err:#}"),
                },
                Err(err) => eprintln!(
                    "QAD waiting for {} and {}: {err}",
                    cert.display(),
                    key.display()
                ),
            }
            tokio::time::sleep(CERT_POLL).await;
        }
    })
}
