//! Spike A (Plan 3 Task 2): llama.cpp RPC through an iroh tunnel on one LAN.
//! Spike B (Plan 3 Task 4) adds `serve-http` and `client-http`.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, bail, ensure};
use bytes::Bytes;
use clap::{Parser, Subcommand};
use http_body_util::{BodyExt as _, Full};
use hyper_util::rt::TokioIo;
use iroh::endpoint::{Connection, PortmapperConfig, presets};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::Instant;

const RPC_ALPN: &[u8] = b"shareloom/rpc/1";
const SPIKE_ALPN: &[u8] = b"shareloom/spike/1";
const HTTP_ALPN: &[u8] = b"shareloom/http/1";
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
const ADDR_TIMEOUT: Duration = Duration::from_secs(5);
const ONLINE_TIMEOUT: Duration = Duration::from_secs(10);
/// The second path sample is taken this long after the first byte.
const PATH_RESAMPLE: Duration = Duration::from_secs(10);

#[derive(Parser)]
#[command(name = "sl-spike", about = "Shareloom iroh tunnel spike")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Accept lan tunnel connections and pipe each bi-stream to 127.0.0.1:<rpc-port>.
    Worker {
        #[arg(long)]
        rpc_port: u16,
        /// 32 raw secret-key bytes; created (mode 0600) when missing.
        #[arg(long)]
        key_file: PathBuf,
    },
    /// Dial a worker by node id and tunnel each TCP connection on <listen> over one bi-stream.
    Head {
        #[arg(long)]
        peer: EndpointId,
        #[arg(long)]
        listen: SocketAddr,
        /// 32 raw secret-key bytes; created (mode 0600) when missing.
        #[arg(long)]
        key_file: PathBuf,
    },
    /// Bind two endpoints with one key and accept on both, or (with the dial flags) dial both.
    SameKey {
        /// 32 raw secret-key bytes; created (mode 0600) when missing.
        #[arg(long)]
        key_file: PathBuf,
        /// The second endpoint's EndpointAddr JSON, dialled with shareloom/spike/1.
        #[arg(long, requires = "dial_id")]
        dial_addr: Option<String>,
        /// The lan endpoint's node id, dialled with shareloom/rpc/1 (mDNS resolves it).
        #[arg(long, requires = "dial_addr")]
        dial_id: Option<EndpointId>,
        /// Dial the node id first, then the EndpointAddr.
        #[arg(long, requires = "dial_addr")]
        id_first: bool,
    },
    /// Serve 127.0.0.1:<llama-port> on shareloom/http/1 through the relay; prints the EndpointAddr JSON.
    ServeHttp {
        #[arg(long)]
        llama_port: u16,
        /// The relay URL (a plain http:// URL works for a local relay).
        #[arg(long)]
        relay: RelayUrl,
        /// 32 raw secret-key bytes; created (mode 0600) when missing.
        #[arg(long)]
        key_file: PathBuf,
    },
    /// Stream chat completions from a serve-http peer; reports TTFT, tok/s, chunks and paths per run.
    ClientHttp {
        /// The EndpointAddr JSON that serve-http prints.
        #[arg(long)]
        peer: String,
        /// The relay URL (a plain http:// URL works for a local relay).
        #[arg(long)]
        relay: RelayUrl,
        /// No IP transports: everything goes through the relay.
        #[arg(long)]
        relay_only: bool,
        #[arg(long)]
        prompt: String,
        #[arg(long)]
        runs: u32,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match Cli::parse().command {
        Command::Worker { rpc_port, key_file } => {
            worker(load_or_create_key(&key_file)?, rpc_port).await
        }
        Command::Head {
            peer,
            listen,
            key_file,
        } => {
            let ep = lan_endpoint(load_or_create_key(&key_file)?).await?;
            head(ep, peer, listen).await
        }
        Command::SameKey {
            key_file,
            dial_addr,
            dial_id,
            id_first,
        } => {
            let key = load_or_create_key(&key_file)?;
            match (dial_addr, dial_id) {
                (Some(addr), Some(id)) => {
                    let addr: EndpointAddr = serde_json::from_str(&addr)
                        .context("--dial-addr is not EndpointAddr JSON")?;
                    same_key_dial(key, addr, id, id_first).await
                }
                _ => same_key_serve(key).await,
            }
        }
        Command::ServeHttp {
            llama_port,
            relay,
            key_file,
        } => serve_http(load_or_create_key(&key_file)?, relay, llama_port).await,
        Command::ClientHttp {
            peer,
            relay,
            relay_only,
            prompt,
            runs,
        } => {
            let peer: EndpointAddr =
                serde_json::from_str(&peer).context("--peer is not EndpointAddr JSON")?;
            client_http(peer, relay, relay_only, &prompt, runs).await
        }
    }
}

/// Loads the 32 raw secret-key bytes from `path`, or creates the file (mode 0600) with a new key.
fn load_or_create_key(path: &Path) -> anyhow::Result<SecretKey> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let Ok(bytes) = <[u8; 32]>::try_from(bytes.as_slice()) else {
                bail!(
                    "{}: expected 32 bytes, found {}",
                    path.display(),
                    bytes.len()
                );
            };
            Ok(SecretKey::from_bytes(&bytes))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
            let mut file = opts
                .open(path)
                .with_context(|| format!("creating {}", path.display()))?;
            std::io::Write::write_all(&mut file, &key.to_bytes())?;
            file.sync_all()?;
            Ok(key)
        }
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

async fn lan_endpoint(key: SecretKey) -> anyhow::Result<Endpoint> {
    Ok(Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![RPC_ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .portmapper_config(PortmapperConfig::Disabled)
        .address_lookup(MdnsAddressLookup::builder().service_name("shareloom-lan"))
        .bind()
        .await?)
}

/// Pipes every bi-stream of an accepted connection to a local TCP port.
#[derive(Debug, Clone)]
struct PipeToTcp {
    target: SocketAddr,
}

impl ProtocolHandler for PipeToTcp {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        print_paths("accepted", &conn);
        while let Ok((send, recv)) = conn.accept_bi().await {
            let target = self.target;
            tokio::spawn(async move {
                let mut tcp = TcpStream::connect(target).await?;
                tcp.set_nodelay(true)?;
                let mut quic = tokio::io::join(recv, send);
                tokio::io::copy_bidirectional(&mut tcp, &mut quic).await?;
                anyhow::Ok(())
            });
        }
        Ok(())
    }
}

/// Logs the connection, then echoes its first bi-stream back.
#[derive(Debug, Clone)]
struct Echo;

impl ProtocolHandler for Echo {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        println!(
            "accepted {} from {}",
            String::from_utf8_lossy(conn.alpn()),
            conn.remote_id()
        );
        let (mut send, mut recv) = conn.accept_bi().await?;
        tokio::io::copy(&mut recv, &mut send).await?;
        send.finish()?;
        conn.closed().await;
        Ok(())
    }
}

async fn worker(key: SecretKey, rpc_port: u16) -> anyhow::Result<()> {
    let ep = lan_endpoint(key).await?;
    let target = SocketAddr::from(([127, 0, 0, 1], rpc_port));
    // The Router must stay alive: dropping it stops accepting.
    let router = Router::builder(ep.clone())
        .accept(RPC_ALPN, PipeToTcp { target })
        .spawn();
    println!("node id {}", ep.id());
    tokio::signal::ctrl_c().await?;
    router.shutdown().await?;
    Ok(())
}

async fn head(ep: Endpoint, worker: EndpointId, listen: SocketAddr) -> anyhow::Result<()> {
    // Id only: mDNS resolves the addresses.
    let conn = tokio::time::timeout(DIAL_TIMEOUT, ep.connect(worker, RPC_ALPN))
        .await
        .context("no connection to the worker within 10 s")??;
    print_paths("head", &conn);
    let listener = TcpListener::bind(listen).await?;
    println!("listening {listen}");
    loop {
        let (mut tcp, _) = listener.accept().await?;
        tcp.set_nodelay(true)?;
        let conn = conn.clone();
        tokio::spawn(async move {
            // One bi-stream per TCP connection.
            let (send, recv) = conn.open_bi().await?;
            let mut quic = tokio::io::join(recv, send);
            tokio::io::copy_bidirectional(&mut tcp, &mut quic).await?;
            anyhow::Ok(())
        });
    }
}

/// A's side of the same-key check: the lan endpoint plus a second endpoint with the same key.
async fn same_key_serve(key: SecretKey) -> anyhow::Result<()> {
    let lan = lan_endpoint(key.clone()).await?;
    let other = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![SPIKE_ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await?;
    let lan_router = Router::builder(lan.clone()).accept(RPC_ALPN, Echo).spawn();
    let other_router = Router::builder(other.clone())
        .accept(SPIKE_ALPN, Echo)
        .spawn();
    println!("node id {}", lan.id());
    let addr = wait_for_ip_addrs(&other).await?;
    println!("{}", serde_json::to_string(&addr)?);
    tokio::signal::ctrl_c().await?;
    lan_router.shutdown().await?;
    other_router.shutdown().await?;
    Ok(())
}

async fn wait_for_ip_addrs(ep: &Endpoint) -> anyhow::Result<EndpointAddr> {
    let deadline = tokio::time::Instant::now() + ADDR_TIMEOUT;
    loop {
        let addr = ep.addr();
        if addr.ip_addrs().next().is_some() {
            return Ok(addr);
        }
        if tokio::time::Instant::now() >= deadline {
            bail!("the second endpoint has no IP address after 5 s");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// B's side of the same-key check: one lan endpoint dials A's second endpoint and A's lan endpoint.
async fn same_key_dial(
    key: SecretKey,
    addr: EndpointAddr,
    id: EndpointId,
    id_first: bool,
) -> anyhow::Result<()> {
    let ep = lan_endpoint(key).await?;
    let mut dials = vec![(addr, SPIKE_ALPN), (EndpointAddr::from(id), RPC_ALPN)];
    if id_first {
        dials.reverse();
    }
    let mut conns = Vec::new();
    let mut failed = 0;
    for (addr, alpn) in dials {
        let alpn_name = String::from_utf8_lossy(alpn);
        match tokio::time::timeout(DIAL_TIMEOUT, dial_and_echo(&ep, addr, alpn)).await {
            Ok(Ok(conn)) => {
                println!("ok {alpn_name} {}", conn.remote_id());
                conns.push(conn);
            }
            Ok(Err(e)) => {
                // iroh's errors are transparent and already print their sources.
                println!("failed {alpn_name}: {e}");
                failed += 1;
            }
            Err(_) => {
                println!("failed {alpn_name}: timed out after 10 s");
                failed += 1;
            }
        }
    }
    for conn in &conns {
        print_paths(&String::from_utf8_lossy(conn.alpn()), conn);
        conn.close(0u32.into(), b"done");
    }
    ep.close().await;
    ensure!(failed == 0, "{failed} of 2 dials failed");
    Ok(())
}

/// Connects, then round-trips one message through the remote's echo handler.
async fn dial_and_echo(
    ep: &Endpoint,
    addr: EndpointAddr,
    alpn: &[u8],
) -> anyhow::Result<Connection> {
    let conn = ep.connect(addr, alpn).await?;
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(b"ping").await?;
    send.finish()?;
    let echo = recv.read_to_end(64).await?;
    ensure!(echo == b"ping", "echo returned {echo:?}");
    Ok(conn)
}

/// The internet endpoint: the given relay, no address lookup; `relay_only` drops the IP transports.
async fn internet_endpoint(
    key: SecretKey,
    relay: RelayUrl,
    relay_only: bool,
) -> anyhow::Result<Endpoint> {
    let mut builder = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![HTTP_ALPN.to_vec()])
        .relay_mode(RelayMode::custom([relay]));
    if relay_only {
        builder = builder.clear_ip_transports();
    }
    Ok(builder.bind().await?)
}

async fn serve_http(key: SecretKey, relay: RelayUrl, llama_port: u16) -> anyhow::Result<()> {
    let ep = internet_endpoint(key, relay, false).await?;
    let target = SocketAddr::from(([127, 0, 0, 1], llama_port));
    // The Router must stay alive: dropping it stops accepting.
    let router = Router::builder(ep.clone())
        .accept(HTTP_ALPN, PipeToTcp { target })
        .spawn();
    // Printed before the relay connects, the address may lack the relay URL.
    tokio::time::timeout(ONLINE_TIMEOUT, ep.online())
        .await
        .context("no relay connection within 10 s")?;
    println!("{}", serde_json::to_string(&ep.addr())?);
    shutdown_signal().await?;
    router.shutdown().await?;
    Ok(())
}

/// Ctrl-C, or SIGTERM (`kill <pid>`).
async fn shutdown_signal() -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate())?;
        tokio::select! {
            r = tokio::signal::ctrl_c() => r?,
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}

async fn client_http(
    peer: EndpointAddr,
    relay: RelayUrl,
    relay_only: bool,
    prompt: &str,
    runs: u32,
) -> anyhow::Result<()> {
    let ep = internet_endpoint(SecretKey::generate(), relay, relay_only).await?;
    let body = serde_json::to_vec(&serde_json::json!({
        "model": "x",
        "stream": true,
        "messages": [{ "role": "user", "content": prompt }],
    }))?;
    let mut reports = Vec::new();
    for run in 1..=runs {
        let report = chat_run(&ep, peer.clone(), &body)
            .await
            .with_context(|| format!("run {run}"))?;
        println!("run {run} {report}");
        reports.push(report);
    }
    println!(
        "mean ttfb={} ttft={} tok/s={}",
        fmt_mean(reports.iter().map(|r| Some(ms(r.ttfb)))),
        fmt_mean(reports.iter().map(|r| r.ttft.map(ms))),
        fmt_mean(reports.iter().map(|r| r.tok_per_s)),
    );
    ep.close().await;
    Ok(())
}

/// One streamed chat completion over a fresh connection.
struct RunReport {
    /// Until the response headers (curl's `time_starttransfer`).
    ttfb: Duration,
    /// Until the first non-empty `delta.content`.
    ttft: Option<Duration>,
    chunks: usize,
    reasoning_chunks: usize,
    /// Content chunks after the first, over the time from the first to the last.
    tok_per_s: Option<f64>,
    path_first_byte: String,
    path_later: String,
}

impl std::fmt::Display for RunReport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "ttfb={:.1}ms ttft={} chunks={} reasoning={} tok/s={} path@first-byte={} path@+10s={}",
            ms(self.ttfb),
            self.ttft.map_or("-".into(), |d| format!("{:.1}ms", ms(d))),
            self.chunks,
            self.reasoning_chunks,
            self.tok_per_s.map_or("-".into(), |t| format!("{t:.1}")),
            self.path_first_byte,
            self.path_later,
        )
    }
}

async fn chat_run(ep: &Endpoint, peer: EndpointAddr, body: &[u8]) -> anyhow::Result<RunReport> {
    let conn = tokio::time::timeout(DIAL_TIMEOUT, ep.connect(peer, HTTP_ALPN))
        .await
        .context("no connection to the peer within 10 s")??;
    let (send, recv) = conn.open_bi().await?;
    let io = TokioIo::new(tokio::io::join(recv, send));
    let (mut tx, http) = hyper::client::conn::http1::handshake::<_, Full<Bytes>>(io).await?;
    let http = tokio::spawn(http);
    // hyper's low-level client adds no Host header.
    let req = hyper::Request::post("/v1/chat/completions")
        .header(hyper::header::HOST, "127.0.0.1")
        .header(hyper::header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::copy_from_slice(body)))?;
    let t0 = Instant::now();
    let mut resp = tx.send_request(req).await?;
    let first_byte = Instant::now();
    let path_first_byte = selected_path(&conn);
    ensure!(resp.status().is_success(), "HTTP {}", resp.status());
    // Sampled 10 s after the first byte, even when the answer ends sooner: the connection stays open until then.
    let later = {
        let conn = conn.clone();
        tokio::spawn(async move {
            tokio::time::sleep_until(first_byte + PATH_RESAMPLE).await;
            selected_path(&conn)
        })
    };
    let mut sse = ChatStream::default();
    let (mut first, mut last) = (None, None);
    while !sse.done {
        let Some(frame) = resp.body_mut().frame().await else {
            break;
        };
        let frame = frame?;
        if let Some(data) = frame.data_ref()
            && sse.push(data) > 0
        {
            let now = Instant::now();
            first.get_or_insert(now);
            last = Some(now);
        }
    }
    let path_later = later.await?;
    conn.close(0u32.into(), b"done");
    http.abort();
    let tok_per_s = match (first, last) {
        (Some(first), Some(last)) if sse.content_chunks > 1 && last > first => {
            Some((sse.content_chunks - 1) as f64 / (last - first).as_secs_f64())
        }
        _ => None,
    };
    Ok(RunReport {
        ttfb: first_byte - t0,
        ttft: first.map(|f| f - t0),
        chunks: sse.content_chunks,
        reasoning_chunks: sse.reasoning_chunks,
        tok_per_s,
        path_first_byte,
        path_later,
    })
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn fmt_mean(values: impl Iterator<Item = Option<f64>>) -> String {
    let values: Vec<f64> = values.flatten().collect();
    if values.is_empty() {
        return "-".into();
    }
    format!("{:.1}", values.iter().sum::<f64>() / values.len() as f64)
}

/// The selected path now, e.g. `ip:192.168.1.5:4433 rtt=1.2ms`; `paths()` is a snapshot.
fn selected_path(conn: &Connection) -> String {
    conn.paths()
        .iter()
        .find(|p| p.is_selected())
        .map_or("none".into(), |p| {
            format!("{} rtt={:.1}ms", p.remote_addr(), ms(p.rtt()))
        })
}

/// Counts the chunks of an OpenAI-style SSE chat stream, fed one body frame at a time.
#[derive(Debug, Default)]
struct ChatStream {
    /// The start of a line whose `\n` hasn't arrived yet.
    pending: Vec<u8>,
    /// Chunks with a non-empty `choices[0].delta.content`.
    content_chunks: usize,
    /// Chunks with a non-empty `choices[0].delta.reasoning_content` (llama-server's thinking).
    reasoning_chunks: usize,
    /// `data: [DONE]` arrived; nothing after it counts.
    done: bool,
}

impl ChatStream {
    /// Feeds one body frame; returns how many content chunks it completed.
    fn push(&mut self, bytes: &[u8]) -> usize {
        if self.done {
            return 0;
        }
        self.pending.extend_from_slice(bytes);
        let mut content = 0;
        while let Some(end) = self.pending.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim_end().strip_prefix("data:") else {
                continue;
            };
            let data = data.trim_start();
            if data == "[DONE]" {
                self.done = true;
                self.pending.clear();
                break;
            }
            let Ok(chunk) = serde_json::from_str::<serde_json::Value>(data) else {
                continue;
            };
            let delta = &chunk["choices"][0]["delta"];
            let non_empty = |v: &serde_json::Value| v.as_str().is_some_and(|s| !s.is_empty());
            if non_empty(&delta["content"]) {
                self.content_chunks += 1;
                content += 1;
            }
            if non_empty(&delta["reasoning_content"]) {
                self.reasoning_chunks += 1;
            }
        }
        content
    }
}

fn print_paths(tag: &str, conn: &Connection) {
    // A snapshot; call again later for a later view.
    let paths = conn.paths();
    for p in paths.iter() {
        println!(
            "{tag} {} {} ip={} relay={} selected={} rtt={:?}",
            conn.remote_id(),
            p.remote_addr(),
            p.is_ip(),
            p.is_relay(),
            p.is_selected(),
            p.rtt()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh dir under the temp dir, removed (that exact path only) on drop.
    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(name: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("sl-spike-{name}-{}-{nanos}", std::process::id()));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn creates_a_missing_key_file_and_loads_it_back() {
        let dir = ScratchDir::new("create");
        let path = dir.0.join("a.key");
        let created = load_or_create_key(&path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(bytes.len(), 32);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let loaded = load_or_create_key(&path).unwrap();
        assert_eq!(loaded.public(), created.public());
    }

    #[test]
    fn rejects_a_key_file_of_the_wrong_length() {
        let dir = ScratchDir::new("short");
        let path = dir.0.join("b.key");
        std::fs::write(&path, [7u8; 31]).unwrap();
        let err = load_or_create_key(&path).unwrap_err();
        assert!(
            format!("{err:#}").contains("expected 32 bytes, found 31"),
            "{err:#}"
        );
        assert_eq!(
            std::fs::read(&path).unwrap(),
            [7u8; 31],
            "the file is left alone"
        );
    }

    fn chunk(field: &str, text: &str) -> String {
        format!(
            "data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"{field}\":{}}}}}]}}\n\n",
            serde_json::to_string(text).unwrap()
        )
    }

    #[test]
    fn counts_content_chunks_split_across_frames() {
        let stream = [chunk("content", "1"), chunk("content", ", 2")].concat();
        let (a, b) = stream.as_bytes().split_at(17);
        let mut sse = ChatStream::default();
        assert_eq!(sse.push(a), 0, "half a line counts nothing");
        assert_eq!(sse.push(b), 2);
        assert_eq!(sse.content_chunks, 2);
        assert!(!sse.done);
    }

    #[test]
    fn counts_reasoning_apart_and_skips_empty_deltas() {
        let role = "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":null}}]}\n\n";
        let empty = chunk("content", "");
        let think = chunk("reasoning_content", "Okay");
        let stream = format!("{role}{empty}{think}: keep-alive\n\nevent: x\r\n");
        let mut sse = ChatStream::default();
        assert_eq!(sse.push(stream.as_bytes()), 0);
        assert_eq!(sse.content_chunks, 0);
        assert_eq!(sse.reasoning_chunks, 1);
    }

    #[test]
    fn stops_at_done_and_accepts_crlf() {
        let stream = format!(
            "{}data: [DONE]\r\n\r\n{}",
            chunk("content", "1").replace('\n', "\r\n"),
            chunk("content", "after")
        );
        let mut sse = ChatStream::default();
        assert_eq!(sse.push(stream.as_bytes()), 1);
        assert!(sse.done);
        assert_eq!(sse.content_chunks, 1, "nothing after [DONE] counts");
    }
}
