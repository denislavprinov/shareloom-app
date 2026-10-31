use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::Context as _;
use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayMode, RelayUrl};
use shareloom_relay::iroh::{IrohSettings, settings_from, spawn_qad, spawn_relay_http};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    move |k: &str| map.get(k).cloned()
}

fn local(cert: Option<(PathBuf, PathBuf)>) -> IrohSettings {
    IrohSettings {
        http_bind: "127.0.0.1:0".parse().unwrap(),
        quic_bind: "127.0.0.1:0".parse().unwrap(),
        cert,
        client_rx_bytes_per_second: 2_097_152,
    }
}

#[test]
fn settings_defaults() {
    let s = settings_from(env(&[]));
    assert_eq!(s.http_bind, "127.0.0.1:3340".parse::<SocketAddr>().unwrap());
    assert_eq!(s.quic_bind, "[::]:7842".parse::<SocketAddr>().unwrap());
    assert_eq!(s.cert, None);
    assert_eq!(s.client_rx_bytes_per_second, 2_097_152);
}

#[test]
fn settings_need_both_cert_files() {
    assert_eq!(
        settings_from(env(&[("IROH_QUIC_CERT", "/c.crt")])).cert,
        None
    );
    let both = settings_from(env(&[
        ("IROH_QUIC_CERT", "/c.crt"),
        ("IROH_QUIC_KEY", "/c.key"),
    ]));
    assert_eq!(
        both.cert,
        Some((PathBuf::from("/c.crt"), PathBuf::from("/c.key")))
    );
}

async fn http_status(addr: SocketAddr, path: &str) -> anyhow::Result<u16> {
    let mut tcp = tokio::net::TcpStream::connect(addr).await?;
    let req = format!("GET {path} HTTP/1.1\r\nHost: relay.test\r\nConnection: close\r\n\r\n");
    tcp.write_all(req.as_bytes()).await?;
    let mut buf = Vec::new();
    tcp.read_to_end(&mut buf).await?;
    let text = String::from_utf8_lossy(&buf);
    Ok(text
        .split_whitespace()
        .nth(1)
        .context("no status line")?
        .parse()?)
}

#[tokio::test]
async fn relay_http_serves_healthz_and_ping() -> anyhow::Result<()> {
    let relay = spawn_relay_http(&local(None)).await?;
    let addr = relay.http_addr().context("http addr")?;
    assert_eq!(http_status(addr, "/healthz").await?, 200);
    assert_eq!(http_status(addr, "/ping").await?, 200);
    relay.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn qad_spawns_with_self_signed_cert() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let (cert, key) = (dir.path().join("relay.crt"), dir.path().join("relay.key"));
    let ck = rcgen::generate_simple_self_signed(vec!["localhost".to_string()])?;
    std::fs::write(&cert, ck.cert.pem())?;
    std::fs::write(&key, ck.signing_key.serialize_pem())?;
    let qad = spawn_qad(&local(Some((cert, key)))).await?;
    assert!(qad.quic_addr().is_some());
    qad.shutdown().await?;
    Ok(())
}

const ALPN: &[u8] = b"shareloom/test-echo/0";

#[tokio::test]
async fn two_endpoints_talk_through_the_relay() -> anyhow::Result<()> {
    let relay = spawn_relay_http(&local(None)).await?;
    let url: RelayUrl = format!("http://{}", relay.http_addr().context("http addr")?).parse()?;
    let builder = || {
        Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::custom([url.clone()]))
            .clear_ip_transports()
    };
    let b = builder().alpns(vec![ALPN.to_vec()]).bind().await?;
    let a = builder().bind().await?;
    tokio::time::timeout(Duration::from_secs(10), b.online())
        .await
        .context("B has no home relay")?;

    let echo = tokio::spawn({
        let b = b.clone();
        async move {
            let conn = b.accept().await.context("endpoint closed")?.await?;
            let (mut send, mut recv) = conn.accept_bi().await?;
            let msg = recv.read_to_end(64).await?;
            send.write_all(&msg).await?;
            send.finish()?;
            conn.closed().await;
            anyhow::Ok(())
        }
    });

    let to_b = EndpointAddr::new(b.id()).with_relay_url(url.clone());
    let conn = tokio::time::timeout(Duration::from_secs(10), a.connect(to_b, ALPN)).await??;
    let (mut send, mut recv) = conn.open_bi().await?;
    let payload = *b"0123456789abcdef";
    send.write_all(&payload).await?;
    send.finish()?;
    assert_eq!(recv.read_to_end(64).await?, payload);
    conn.close(0u32.into(), b"done");
    echo.await??;
    a.close().await;
    b.close().await;
    relay.shutdown().await?;
    Ok(())
}
