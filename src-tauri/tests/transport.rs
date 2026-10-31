//! The iroh transport on loopback: membership, the RPC rules, tunnels and the relay address.
//! Lan dials use an explicit `127.0.0.1:<port>` address, so nothing depends on mDNS.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::Context as _;
use futures_util::future::BoxFuture;
use iroh::{EndpointAddr, EndpointId, RelayUrl, SecretKey, TransportAddr, Watcher as _};
use shareloom_app_lib::runtime::engine::ENGINE_BUILD;
use shareloom_app_lib::runtime::reasons::{ENGINE_MISMATCH, NOT_SERVING};
use shareloom_app_lib::runtime::transport::{
    ALPN_HTTP, ALPN_RPC, Allowlist, BiStream, Hello, Inbound, Mode, OpenError, PeerAddr,
    RPC_SPLIT_ONLY, SharedAllowlist, Transport, accept_hello, pipe_to_local,
};
use shareloom_app_lib::runtime::{
    HeadRef, Layout, ModelConfig, NetworkMode, Peer, RunWhen, RuntimeLoom,
};
use shareloom_relay::iroh::{IrohSettings, spawn_relay_http};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const LOOM: &str = "LM-7K2Q-9XWD";
const OTHER_LOOM: &str = "LM-3MPA-4RTV";
const LAN_LOOM: &str = "LM-4QHN-7ZKD";

/// What the fake `Inbound` does with an RPC stream.
#[derive(Clone)]
enum RpcBehaviour {
    /// `accept_hello`, then echo the stream back.
    Echo,
    /// `accept_hello`, then pipe the stream to this local port.
    Pipe(u16),
    /// Return `Err(reason)` without replying.
    Refuse(String),
}

struct FakeInbound {
    http_calls: AtomicUsize,
    rpc_calls: AtomicUsize,
    rpc: Mutex<RpcBehaviour>,
}

impl FakeInbound {
    fn new() -> Arc<Self> {
        Arc::new(FakeInbound {
            http_calls: AtomicUsize::new(0),
            rpc_calls: AtomicUsize::new(0),
            rpc: Mutex::new(RpcBehaviour::Echo),
        })
    }

    fn calls(&self) -> usize {
        self.http_calls.load(Ordering::SeqCst) + self.rpc_calls.load(Ordering::SeqCst)
    }
}

async fn echo(mut s: BiStream) {
    let _ = tokio::io::copy(&mut s.recv, &mut s.send).await;
    let _ = s.send.finish();
}

impl Inbound for FakeInbound {
    fn rpc(
        &self,
        _loom_id: String,
        _hello: Hello,
        mut s: BiStream,
    ) -> BoxFuture<'static, Result<(), String>> {
        self.rpc_calls.fetch_add(1, Ordering::SeqCst);
        let behaviour = self.rpc.lock().unwrap().clone();
        Box::pin(async move {
            match behaviour {
                RpcBehaviour::Refuse(reason) => Err(reason),
                RpcBehaviour::Echo => {
                    accept_hello(&mut s).await.map_err(|e| e.to_string())?;
                    echo(s).await;
                    Ok(())
                }
                RpcBehaviour::Pipe(port) => {
                    accept_hello(&mut s).await.map_err(|e| e.to_string())?;
                    pipe_to_local(s, port).await.map_err(|e| e.to_string())
                }
            }
        })
    }

    fn http(
        &self,
        _mode: Mode,
        _loom_id: String,
        _peer: EndpointId,
        s: BiStream,
    ) -> BoxFuture<'static, ()> {
        self.http_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(echo(s))
    }
}

struct Node {
    transport: Transport,
    allow: SharedAllowlist,
    inbound: Arc<FakeInbound>,
    id: EndpointId,
    machine_id: String,
}

impl Node {
    async fn lan(machine_id: &str) -> anyhow::Result<Node> {
        let node = Node::new(machine_id, None).await?;
        node.transport.set_modes(true, false).await?;
        Ok(node)
    }

    async fn new(machine_id: &str, relay: Option<RelayUrl>) -> anyhow::Result<Node> {
        let secret = SecretKey::generate();
        let id = secret.public();
        let allow: SharedAllowlist = Arc::new(RwLock::new(Allowlist::default()));
        let inbound = FakeInbound::new();
        let transport = match relay {
            Some(url) => {
                Transport::start_with_relay(secret, allow.clone(), inbound.clone(), url).await?
            }
            None => Transport::start(secret, allow.clone(), inbound.clone()).await?,
        };
        Ok(Node {
            transport,
            allow,
            inbound,
            id,
            machine_id: machine_id.into(),
        })
    }

    fn peer(&self) -> Peer {
        Peer {
            uid: format!("uid-{}", self.machine_id),
            machine_id: self.machine_id.clone(),
            node_id: self.id.to_string(),
            node_addr: None,
            given_memory_gb: Some(8.0),
            online: true,
            ready: true,
        }
    }

    /// This node's loopback address, as a lan peer dials it.
    fn lan_addr(&self) -> PeerAddr {
        let endpoint = self.transport.endpoint().expect("endpoint bound");
        let port = endpoint
            .bound_sockets()
            .into_iter()
            .find(SocketAddr::is_ipv4)
            .expect("an IPv4 socket")
            .port();
        PeerAddr {
            node_id: self.id,
            addr: Some(EndpointAddr::new(self.id).with_ip_addr((Ipv4Addr::LOCALHOST, port).into())),
        }
    }

    /// Replaces the allowlist with `looms`, as a sync would.
    fn sync(&self, looms: &[RuntimeLoom]) {
        *self.allow.write().unwrap() = Allowlist::from_looms(looms, &self.machine_id);
    }
}

fn loom(
    loom_id: &str,
    network: NetworkMode,
    layout: Layout,
    peers: &[&Node],
    head: Option<&Node>,
) -> RuntimeLoom {
    RuntimeLoom {
        loom_id: loom_id.into(),
        network,
        layout,
        model_id: "placeholder-small".into(),
        config: ModelConfig {
            memory_gb: 8.0,
            gpu_cap_pct: 80,
            run_when: RunWhen::Always,
            paused: false,
        },
        peers: peers.iter().map(|n| n.peer()).collect(),
        head: head.map(|h| HeadRef {
            machine_id: h.machine_id.clone(),
        }),
    }
}

fn hello(loom_id: &str) -> Hello {
    Hello {
        v: 1,
        loom_id: loom_id.into(),
        engine: ENGINE_BUILD.into(),
        layers: None,
        output: false,
        standby: false,
    }
}

/// Writes `msg`, shuts the write side down, and reads the echo back, all through `BiStream`'s tokio traits.
async fn round_trip(mut s: BiStream, msg: &[u8]) -> anyhow::Result<Vec<u8>> {
    s.write_all(msg).await?;
    s.shutdown().await?;
    let mut back = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), s.read_to_end(&mut back))
        .await
        .context("no echo within 10 s")??;
    Ok(back)
}

fn refusal(r: Result<BiStream, OpenError>) -> String {
    match r {
        Err(OpenError::Refused(reason)) => reason,
        Err(other) => panic!("expected Refused, got {other:?}"),
        Ok(_) => panic!("expected Refused, got a stream"),
    }
}

#[tokio::test]
async fn member_can_open_http_stream() -> anyhow::Result<()> {
    let a = Node::lan("machine-a").await?;
    let b = Node::lan("machine-b").await?;
    a.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&b], None)]);
    b.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&a], None)]);

    let s = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await?;
    assert_eq!(round_trip(s, b"ping over iroh").await?, b"ping over iroh");
    assert_eq!(b.inbound.http_calls.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
async fn non_member_node_is_refused() -> anyhow::Result<()> {
    let a = Node::lan("machine-a").await?;
    let b = Node::lan("machine-b").await?;
    let c = Node::lan("machine-c").await?;
    a.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&b], None)]);
    b.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&c], None)]);

    // B's member guard closes the connection with 403.
    let r = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), "not a member");
    assert_eq!(b.inbound.calls(), 0);
    Ok(())
}

#[tokio::test]
async fn member_of_other_loom_is_refused_for_this_loom() -> anyhow::Result<()> {
    let a = Node::lan("machine-a").await?;
    let b = Node::lan("machine-b").await?;
    let c = Node::lan("machine-c").await?;
    a.sync(&[loom(
        OTHER_LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&b],
        None,
    )]);
    b.sync(&[
        loom(LOOM, NetworkMode::Lan, Layout::Split, &[&a], None),
        loom(OTHER_LOOM, NetworkMode::Lan, Layout::Split, &[&c], None),
    ]);

    let r = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(OTHER_LOOM))
        .await;
    assert_eq!(refusal(r), "not a member of this loom");
    assert_eq!(b.inbound.calls(), 0);
    Ok(())
}

#[tokio::test]
async fn rpc_stream_only_from_current_head() -> anyhow::Result<()> {
    let head = Node::lan("machine-a").await?;
    let worker = Node::lan("machine-b").await?;
    let other = Node::lan("machine-c").await?;
    head.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&worker, &other],
        Some(&head),
    )]);
    other.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head, &worker],
        Some(&head),
    )]);
    worker.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head, &other],
        Some(&head),
    )]);

    let r = other
        .transport
        .open(Mode::Lan, &worker.lan_addr(), ALPN_RPC, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), "not the head");
    assert_eq!(worker.inbound.rpc_calls.load(Ordering::SeqCst), 0);

    let s = head
        .transport
        .open(Mode::Lan, &worker.lan_addr(), ALPN_RPC, &hello(LOOM))
        .await?;
    assert_eq!(round_trip(s, b"rpc bytes").await?, b"rpc bytes");
    assert_eq!(worker.inbound.rpc_calls.load(Ordering::SeqCst), 1);

    // The head moves to the worker itself: no machine may send it RPC now.
    worker.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head, &other],
        Some(&worker),
    )]);
    let r = head
        .transport
        .open(Mode::Lan, &worker.lan_addr(), ALPN_RPC, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), "this machine is the head");
    assert_eq!(worker.inbound.rpc_calls.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
async fn rpc_engine_mismatch_is_refused() -> anyhow::Result<()> {
    let head = Node::lan("machine-a").await?;
    let worker = Node::lan("machine-b").await?;
    head.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&worker],
        Some(&head),
    )]);
    worker.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head],
        Some(&head),
    )]);

    let old = Hello {
        engine: "b0".into(),
        ..hello(LOOM)
    };
    let r = head
        .transport
        .open(Mode::Lan, &worker.lan_addr(), ALPN_RPC, &old)
        .await;
    assert_eq!(refusal(r), ENGINE_MISMATCH);
    assert_eq!(worker.inbound.rpc_calls.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn rpc_refused_when_inbound_not_serving() -> anyhow::Result<()> {
    let head = Node::lan("machine-a").await?;
    let worker = Node::lan("machine-b").await?;
    head.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&worker],
        Some(&head),
    )]);
    worker.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head],
        Some(&head),
    )]);
    *worker.inbound.rpc.lock().unwrap() = RpcBehaviour::Refuse(NOT_SERVING.into());

    let r = head
        .transport
        .open(Mode::Lan, &worker.lan_addr(), ALPN_RPC, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), "Not serving");
    assert_eq!(worker.inbound.rpc_calls.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
async fn allowlist_updates_take_effect_for_new_connections() -> anyhow::Result<()> {
    let a = Node::lan("machine-a").await?;
    let b = Node::lan("machine-b").await?;
    a.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&b], None)]);
    b.sync(&[]);

    let r = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), "not a member");

    b.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&a], None)]);
    let s = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await?;
    assert_eq!(round_trip(s, b"now a member").await?, b"now a member");

    // The open connection stays, but its next stream meets the new allowlist.
    b.sync(&[]);
    let r = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), "not a member of this loom");
    assert_eq!(b.inbound.http_calls.load(Ordering::SeqCst), 1);
    Ok(())
}

/// The stream ends (EOF or an error) within 2 s; `None` when it is still open.
async fn ends_soon(s: &mut BiStream) -> Option<()> {
    let mut rest = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), s.read_to_end(&mut rest))
        .await
        .ok()
        .map(|_| ())
}

/// Sends `msg` on a live stream and reads its echo, leaving the stream open.
async fn echo_once(s: &mut BiStream, msg: &[u8]) -> anyhow::Result<()> {
    s.write_all(msg).await?;
    let mut back = vec![0; msg.len()];
    tokio::time::timeout(Duration::from_secs(10), s.read_exact(&mut back))
        .await
        .context("no echo within 10 s")??;
    anyhow::ensure!(back == msg, "echoed {back:?}");
    Ok(())
}

#[tokio::test]
async fn revalidate_ends_rpc_stream_of_former_head() -> anyhow::Result<()> {
    let head = Node::lan("machine-a").await?;
    let worker = Node::lan("machine-b").await?;
    let next = Node::lan("machine-c").await?;
    head.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&worker, &next],
        Some(&head),
    )]);
    worker.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head, &next],
        Some(&head),
    )]);

    let mut s = head
        .transport
        .open(Mode::Lan, &worker.lan_addr(), ALPN_RPC, &hello(LOOM))
        .await?;
    echo_once(&mut s, b"layers").await?;

    // The head moves on; the old head is still a member, so only its RPC stream goes.
    worker.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head, &next],
        Some(&next),
    )]);
    worker.transport.revalidate();
    assert!(
        ends_soon(&mut s).await.is_some(),
        "the RPC stream is still open"
    );

    let mut http = head
        .transport
        .open(Mode::Lan, &worker.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await?;
    echo_once(&mut http, b"still a member").await?;
    Ok(())
}

#[tokio::test]
async fn revalidate_closes_removed_member() -> anyhow::Result<()> {
    let a = Node::lan("machine-a").await?;
    let b = Node::lan("machine-b").await?;
    a.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&b], None)]);
    b.sync(&[loom(LOOM, NetworkMode::Lan, Layout::Split, &[&a], None)]);

    let mut s = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await?;
    echo_once(&mut s, b"in flight").await?;

    b.sync(&[]);
    b.transport.revalidate();
    assert!(
        ends_soon(&mut s).await.is_some(),
        "the HTTP stream is still open"
    );
    // Its connection closed too: the next stream dials again and meets the member guard.
    let r = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_HTTP, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), "not a member");
    Ok(())
}

#[tokio::test]
async fn lan_endpoint_has_no_relay() -> anyhow::Result<()> {
    let a = Node::lan("machine-a").await?;
    let endpoint = a.transport.endpoint().expect("endpoint bound");
    assert_eq!(endpoint.addr().relay_urls().count(), 0);
    assert!(endpoint.home_relay_status().get().is_empty());
    assert_eq!(a.transport.internet_addr(), None);
    Ok(())
}

/// A local echo server, standing in for the worker's rpc-server; returns its port.
async fn local_echo_server() -> anyhow::Result<u16> {
    let rpc_server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let rpc_port = rpc_server.local_addr()?.port();
    tokio::spawn(async move {
        while let Ok((mut tcp, _)) = rpc_server.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = tcp.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    Ok(rpc_port)
}

/// Two TCP connections to the tunnel's port, each echoed back. llama-server opens one TCP
/// connection per RPC device use: each gets its own stream.
async fn tunnel_round_trips(port: u16) -> anyhow::Result<()> {
    for msg in [&b"first connection"[..], &b"second connection"[..]] {
        let mut tcp = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
        tcp.write_all(msg).await?;
        let mut back = vec![0; msg.len()];
        tokio::time::timeout(Duration::from_secs(10), tcp.read_exact(&mut back))
            .await
            .context("no echo through the tunnel within 10 s")??;
        assert_eq!(back, msg);
    }
    Ok(())
}

#[tokio::test]
async fn rpc_tunnel_pipes_bytes() -> anyhow::Result<()> {
    let rpc_port = local_echo_server().await?;
    let head = Node::lan("machine-a").await?;
    let worker = Node::lan("machine-b").await?;
    head.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&worker],
        Some(&head),
    )]);
    worker.sync(&[loom(
        LOOM,
        NetworkMode::Lan,
        Layout::Split,
        &[&head],
        Some(&head),
    )]);
    *worker.inbound.rpc.lock().unwrap() = RpcBehaviour::Pipe(rpc_port);

    let tunnel = head
        .transport
        .rpc_tunnel(Mode::Lan, &worker.lan_addr(), hello(LOOM))
        .await?;
    tunnel_round_trips(tunnel.port).await?;
    assert_eq!(worker.inbound.rpc_calls.load(Ordering::SeqCst), 2);

    let port = tunnel.port;
    drop(tunnel);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .is_err()
    );
    Ok(())
}

fn local_relay() -> IrohSettings {
    IrohSettings {
        http_bind: "127.0.0.1:0".parse().unwrap(),
        quic_bind: "127.0.0.1:0".parse().unwrap(),
        cert: None,
        client_rx_bytes_per_second: 2_097_152,
    }
}

#[tokio::test]
async fn internet_addr_is_json_endpoint_addr_with_relay() -> anyhow::Result<()> {
    let relay = spawn_relay_http(&local_relay()).await?;
    let url: RelayUrl = format!("http://{}", relay.http_addr().context("http addr")?).parse()?;
    let a = Node::new("machine-a", Some(url.clone())).await?;
    assert_eq!(a.transport.internet_addr(), None);

    a.transport.set_modes(false, true).await?;
    let endpoint = a.transport.endpoint().expect("endpoint bound");
    tokio::time::timeout(Duration::from_secs(10), endpoint.online())
        .await
        .context("no home relay within 10 s")?;

    let json = a.transport.internet_addr().context("internet addr")?;
    let addr: EndpointAddr = serde_json::from_str(&json)?;
    assert_eq!(addr.id, a.id);
    assert!(addr.addrs.contains(&TransportAddr::Relay(url)), "{json}");

    a.transport.set_modes(false, false).await?;
    assert_eq!(a.transport.internet_addr(), None);
    relay.shutdown().await?;
    Ok(())
}

/// A node bound for internet looms only, on the relay at `url`.
async fn internet_node(machine_id: &str, url: RelayUrl) -> anyhow::Result<Node> {
    let node = Node::new(machine_id, Some(url)).await?;
    node.transport.set_modes(false, true).await?;
    Ok(node)
}

/// Waits until `node`'s endpoint has its home relay, so a dial by id through the relay reaches it.
async fn online(node: &Node) -> anyhow::Result<()> {
    let endpoint = node.transport.endpoint().expect("endpoint bound");
    tokio::time::timeout(Duration::from_secs(10), endpoint.online())
        .await
        .context("no home relay within 10 s")
}

/// An internet dial with no published address: `EndpointAddr::new(id)` plus this node's own relay.
fn by_relay(node: &Node) -> PeerAddr {
    PeerAddr {
        node_id: node.id,
        addr: None,
    }
}

#[tokio::test]
async fn rpc_tunnel_in_internet_mode_through_relay() -> anyhow::Result<()> {
    let rpc_port = local_echo_server().await?;
    let relay = spawn_relay_http(&local_relay()).await?;
    let url: RelayUrl = format!("http://{}", relay.http_addr().context("http addr")?).parse()?;
    let a = internet_node("machine-a", url.clone()).await?;
    let b = internet_node("machine-b", url).await?;
    online(&b).await?;
    a.sync(&[loom(
        LOOM,
        NetworkMode::Internet,
        Layout::Split,
        &[&b],
        Some(&a),
    )]);
    b.sync(&[loom(
        LOOM,
        NetworkMode::Internet,
        Layout::Split,
        &[&a],
        Some(&a),
    )]);
    *b.inbound.rpc.lock().unwrap() = RpcBehaviour::Pipe(rpc_port);

    let tunnel = a
        .transport
        .rpc_tunnel(Mode::Internet, &by_relay(&b), hello(LOOM))
        .await?;
    tunnel_round_trips(tunnel.port).await?;
    assert_eq!(b.inbound.rpc_calls.load(Ordering::SeqCst), 2);

    drop(tunnel);
    relay.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn rpc_in_internet_mode_refused_for_copies_loom() -> anyhow::Result<()> {
    let relay = spawn_relay_http(&local_relay()).await?;
    let url: RelayUrl = format!("http://{}", relay.http_addr().context("http addr")?).parse()?;
    let a = internet_node("machine-a", url.clone()).await?;
    let b = internet_node("machine-b", url).await?;
    online(&b).await?;
    a.sync(&[loom(
        LOOM,
        NetworkMode::Internet,
        Layout::Copies,
        &[&b],
        Some(&a),
    )]);
    b.sync(&[loom(
        LOOM,
        NetworkMode::Internet,
        Layout::Copies,
        &[&a],
        Some(&a),
    )]);

    let r = a
        .transport
        .open(Mode::Internet, &by_relay(&b), ALPN_RPC, &hello(LOOM))
        .await;
    assert_eq!(refusal(r), RPC_SPLIT_ONLY);
    assert_eq!(b.inbound.rpc_calls.load(Ordering::SeqCst), 0);

    relay.shutdown().await?;
    Ok(())
}

/// A regression guard: `open` refuses a lan dial whose address carries a relay URL or a non-LAN IP
/// before any dial, whatever the ALPN or the allowlist. The case that matters is a remote that shares
/// a lan loom and a split internet loom with this machine on an internet-bound endpoint, where the
/// endpoint hooks no longer guard lan RPC (`dial_needs_path_guard` covers the paths it gains later).
#[tokio::test]
async fn lan_rpc_still_refuses_relay_and_public_addrs_while_internet_bound() -> anyhow::Result<()> {
    let relay = spawn_relay_http(&local_relay()).await?;
    let url: RelayUrl = format!("http://{}", relay.http_addr().context("http addr")?).parse()?;
    let a = Node::new("machine-a", Some(url.clone())).await?;
    let b = Node::new("machine-b", Some(url.clone())).await?;
    a.transport.set_modes(true, true).await?;
    b.transport.set_modes(true, true).await?;
    let looms = |peer: &Node| {
        [
            loom(LAN_LOOM, NetworkMode::Lan, Layout::Split, &[peer], Some(&a)),
            loom(
                LOOM,
                NetworkMode::Internet,
                Layout::Split,
                &[peer],
                Some(&a),
            ),
        ]
    };
    a.sync(&looms(&b));
    b.sync(&looms(&a));

    let via_relay = PeerAddr {
        node_id: b.id,
        addr: Some(EndpointAddr::new(b.id).with_relay_url(url)),
    };
    assert!(matches!(
        a.transport
            .open(Mode::Lan, &via_relay, ALPN_RPC, &hello(LAN_LOOM))
            .await,
        Err(OpenError::Guard)
    ));
    let public = PeerAddr {
        node_id: b.id,
        addr: Some(EndpointAddr::new(b.id).with_ip_addr("203.0.113.7:4433".parse()?)),
    };
    assert!(matches!(
        a.transport
            .open(Mode::Lan, &public, ALPN_RPC, &hello(LAN_LOOM))
            .await,
        Err(OpenError::Guard)
    ));
    assert_eq!(b.inbound.rpc_calls.load(Ordering::SeqCst), 0);

    // Last: `open` returns a cached connection before it checks the address.
    let s = a
        .transport
        .open(Mode::Lan, &b.lan_addr(), ALPN_RPC, &hello(LAN_LOOM))
        .await?;
    assert_eq!(round_trip(s, b"lan rpc").await?, b"lan rpc");
    assert_eq!(b.inbound.rpc_calls.load(Ordering::SeqCst), 1);

    relay.shutdown().await?;
    Ok(())
}
