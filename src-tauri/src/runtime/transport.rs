//! The iroh transport: one endpoint with the machine's key behind a `Router`, the member allowlist,
//! the lan guards, the `Hello` frames and the local RPC tunnels.
//!
//! Spike A ruled out two endpoints with one key, so lan and internet looms share one endpoint and the
//! lan rules hold per connection. A connection is lan-mode when no internet loom is synced, when its
//! remote is admitted only for lan looms, or when its first admitted `Hello` names a lan loom; this
//! holds for `ALPN_RPC` too, which carries lan looms and split internet looms. Lan-mode connections use
//! LAN IPs only (and, for later paths, global IPv6 addresses on this machine's own link), never a
//! relay.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use futures_util::StreamExt as _;
use futures_util::future::BoxFuture;
use iroh::address_lookup::AddrFilter;
use iroh::endpoint::{
    AfterHandshakeOutcome, BeforeConnectOutcome, ConnectError, ConnectWithOptsError,
    ConnectingError, Connection, ConnectionError, EndpointHooks, IdleTimeout, Incoming,
    IncomingAddr, PathEvent, PathEventStream, PortmapperConfig, QuicTransportConfig, RecvStream,
    SendStream, WeakConnectionHandle, presets,
};
use iroh::protocol::{AcceptError, IncomingFilterOutcome, ProtocolHandler, Router};
use iroh::unstable_net_report::NetReport;
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey, TransportAddr, Watcher,
};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use netdev::interface::types::InterfaceType;
use netdev::ipnet::Ipv6Net;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::{JoinHandle, JoinSet};

use super::engine::ENGINE_BUILD;
use super::types::reasons::{ENGINE_MISMATCH, NOT_SERVING};
use super::types::{NetworkMode, Peer, RuntimeLoom};

pub const ALPN_RPC: &[u8] = b"shareloom/rpc/1";
pub const ALPN_HTTP: &[u8] = b"shareloom/http/1";

/// The mDNS service iroh announces lan endpoints under (`_shareloom-lan._udp`, in `Info.plist`).
const MDNS_SERVICE: &str = "shareloom-lan";
/// Used only when every configured relay URL fails to parse.
const FALLBACK_RELAY_URL: &str = "https://relay.loomshare.app";
/// The RTDB rules' limit on a presence `nodeAddr` (`firebase/database.rules.json`).
const NODE_ADDR_MAX: usize = 1024;
const MAX_FRAME: usize = 16 * 1024;
/// How long the accepting side waits for a stream's `Hello`: over the internet that may take relay
/// round trips.
const HELLO_TIMEOUT: Duration = Duration::from_secs(15);
/// Idle timeout for every connection, headroom over noq's 30 s default. iroh's 5 s keep-alive is
/// what keeps a quiet split loom's RPC connections (held open by `llama-server` between requests)
/// open through NAT and relay idling; a silent outage still ends a path after iroh's own path idle
/// limits (15 s direct, 30 s relay), and the connection with its last path.
const MAX_IDLE: Duration = Duration::from_secs(60);

/// How long a dial may take: 30 s over the internet, for relay round trips plus hole punching.
pub fn dial_timeout(mode: Mode) -> Duration {
    match mode {
        Mode::Lan => Duration::from_secs(10),
        Mode::Internet => Duration::from_secs(30),
    }
}

/// How long the opening side waits for a stream's `HelloReply`. A split internet loom's worker
/// pre-seeds its tensor cache from its own GGUF before it answers the head's RPC `Hello`, so an
/// internet RPC stream gets 6 min.
pub fn reply_timeout(mode: Mode, alpn: &[u8]) -> Duration {
    match mode {
        Mode::Lan => Duration::from_secs(10),
        Mode::Internet if alpn == ALPN_RPC => Duration::from_secs(6 * 60),
        Mode::Internet => Duration::from_secs(30),
    }
}

/// Connection close codes, sent with the reason as the close reason.
const CLOSE_NOT_A_MEMBER: u32 = 403;
const CLOSE_LAN_ONLY: u32 = 451;
const NOT_A_MEMBER: &str = "not a member";
const LAN_ONLY: &str = "lan only";

/// Stream refusals.
const NOT_A_MEMBER_OF_LOOM: &str = "not a member of this loom";
const WRONG_MODE: &str = "wrong connection mode";
/// An `ALPN_RPC` stream for a copies loom (an internet loom whose members each run a whole copy).
pub const RPC_SPLIT_ONLY: &str = "rpc is for split looms";
const HEAD_IS_ME: &str = "this machine is the head";
const NOT_THE_HEAD: &str = "not the head";
const UNKNOWN_PROTOCOL: &str = "unknown protocol";
const BAD_HELLO: &str = "bad hello";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Mode {
    Lan,
    Internet,
}

impl From<NetworkMode> for Mode {
    fn from(network: NetworkMode) -> Mode {
        match network {
            NetworkMode::Lan => Mode::Lan,
            NetworkMode::Internet => Mode::Internet,
        }
    }
}

/// Private, link-local and loopback addresses: `10/8`, `172.16/12`, `192.168/16`, `169.254/16`,
/// `127/8`, `fc00::/7`, `fe80::/10` and `::1`. CGNAT (`100.64/10`) and global IPv6 are not LAN.
pub fn is_lan_addr(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unique_local() || v6.is_unicast_link_local(),
    }
}

fn is_lan_transport(addr: &TransportAddr) -> bool {
    matches!(addr, TransportAddr::Ip(s) if is_lan_addr(s.ip()))
}

/// Interface names of VPNs and tunnels (macOS, Linux, and Windows friendly names, lowercased): their
/// prefixes are never on-link.
const TUNNEL_NAMES: &[&str] = &[
    "utun",
    "tun",
    "tap",
    "wg",
    "wireguard",
    "tailscale",
    "zt",
    "ppp",
    "ipsec",
    "gif",
    "stf",
    "teredo",
    "6to4",
    "isatap",
];
/// A broader prefix is a misconfiguration, never one link.
const MIN_ON_LINK_PREFIX: u8 = 48;

/// One local interface, as the on-link check reads it.
#[derive(Debug, Clone)]
struct LocalIface {
    /// The OS name and, on Windows, the friendly name.
    names: Vec<String>,
    up: bool,
    loopback: bool,
    /// Point-to-point by flag, or a tunnel by the OS's interface type.
    tunnel: bool,
    ipv6: Vec<Ipv6Net>,
}

fn is_tunnel_name(name: &str) -> bool {
    let name = name.to_lowercase();
    TUNNEL_NAMES.iter().any(|t| name.starts_with(t))
}

/// Global unicast: not loopback, unspecified, multicast, ULA, link-local or IPv4-mapped.
fn is_global_v6(ip: Ipv6Addr) -> bool {
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_unique_local()
        || ip.is_unicast_link_local()
        || ip.to_ipv4_mapped().is_some())
}

/// The global IPv6 prefixes on this machine's own links (SLAAC's `/64`s), from interfaces that are up
/// and are not loopback, point-to-point, or a VPN or tunnel by type or name.
fn on_link_v6(ifaces: &[LocalIface]) -> Vec<Ipv6Net> {
    let mut nets: Vec<Ipv6Net> = ifaces
        .iter()
        .filter(|i| i.up && !i.loopback && !i.tunnel)
        .filter(|i| !i.names.iter().any(|name| is_tunnel_name(name)))
        .flat_map(|i| &i.ipv6)
        .filter(|net| net.prefix_len() >= MIN_ON_LINK_PREFIX && is_global_v6(net.addr()))
        .map(Ipv6Net::trunc)
        .collect();
    nets.sort();
    nets.dedup();
    nets
}

/// This machine's on-link global IPv6 prefixes, read from the OS now (network changes move them).
fn local_on_link_v6() -> Vec<Ipv6Net> {
    let ifaces: Vec<LocalIface> = netdev::get_interfaces()
        .into_iter()
        .map(|i| LocalIface {
            up: i.is_up(),
            loopback: i.is_loopback(),
            tunnel: i.is_point_to_point()
                || matches!(
                    i.if_type,
                    InterfaceType::Tunnel
                        | InterfaceType::Ppp
                        | InterfaceType::Slip
                        | InterfaceType::ProprietaryVirtual
                ),
            names: [Some(i.name), i.friendly_name]
                .into_iter()
                .flatten()
                .collect(),
            ipv6: i.ipv6,
        })
        .collect();
    on_link_v6(&ifaces)
}

/// `is_lan_addr`, or a global IPv6 address inside one of the `on_link` prefixes. `on_link` runs only
/// for an address `is_lan_addr` doesn't admit (reading the interfaces takes a few ms).
fn is_lan_path_ip_with(ip: IpAddr, on_link: impl FnOnce() -> Vec<Ipv6Net>) -> bool {
    if is_lan_addr(ip) {
        return true;
    }
    match ip.to_canonical() {
        IpAddr::V6(v6) => on_link().iter().any(|net| net.contains(&v6)),
        IpAddr::V4(_) => false,
    }
}

/// A lan connection's path to `ip` stays on the local network: a LAN address (`is_lan_addr`), or a
/// global IPv6 address inside the on-link prefix of one of this machine's own interfaces (VPNs and
/// tunnels excluded). On a dual-stack LAN with SLAAC, QUIC opens a path over the global addresses of
/// the shared `/64`, and that traffic never crosses the router.
pub fn is_lan_path_ip(ip: IpAddr) -> bool {
    is_lan_path_ip_with(ip, local_on_link_v6)
}

fn is_lan_path(addr: &TransportAddr) -> bool {
    matches!(addr, TransportAddr::Ip(s) if is_lan_path_ip(s.ip()))
}

/// No relay URL and no non-LAN IP. An address with no entries (a dial by id) passes.
fn is_lan_endpoint_addr(addr: &EndpointAddr) -> bool {
    addr.addrs.iter().all(is_lan_transport)
}

/// The Shareloom iroh relay: `SHARELOOM_IROH_RELAY_URL` at runtime, else the same key at build time
/// (forwarded by `build.rs`), else `relay_base_url()`.
pub fn iroh_relay_url() -> RelayUrl {
    iroh_relay_url_from(
        std::env::var("SHARELOOM_IROH_RELAY_URL").ok(),
        option_env!("SHARELOOM_IROH_RELAY_URL"),
        crate::config::relay_base_url(),
    )
}

/// The first non-empty value that parses wins.
fn iroh_relay_url_from(runtime: Option<String>, compiled: Option<&str>, base: String) -> RelayUrl {
    runtime
        .as_deref()
        .into_iter()
        .chain(compiled)
        .chain([base.as_str()])
        .filter(|url| !url.is_empty())
        .find_map(|url| url.parse().ok())
        .unwrap_or_else(|| {
            FALLBACK_RELAY_URL
                .parse()
                .expect("the fallback relay URL parses")
        })
}

/// The first frame on every stream, from the opening side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub v: u8,
    pub loom_id: String,
    pub engine: String,
    pub layers: Option<[u32; 2]>,
    /// A split internet loom's worker also holds the output layer: only a head leaving it on its last
    /// worker sets this (an older app, the dev override, or a model whose table can't be read).
    #[serde(default)]
    pub output: bool,
    /// A notice to a split internet loom's member that it stands by (outside the chosen set).
    #[serde(default)]
    pub standby: bool,
}

/// The accepting side's answer to a `Hello`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum HelloReply {
    Ok,
    Refused { reason: String },
}

fn invalid_data(e: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, e)
}

/// `serde_json` bytes behind a u32 big-endian length, at most 16 KiB.
pub async fn write_frame<T: Serialize>(s: &mut SendStream, v: &T) -> io::Result<()> {
    let body = serde_json::to_vec(v).map_err(invalid_data)?;
    if body.len() > MAX_FRAME {
        return Err(invalid_data("frame over 16 KiB"));
    }
    let mut frame = Vec::with_capacity(4 + body.len());
    frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
    frame.extend_from_slice(&body);
    // noq's inherent `write_all` would shadow tokio's and return a noq error.
    tokio::io::AsyncWriteExt::write_all(s, &frame).await
}

pub async fn read_frame<T: DeserializeOwned>(r: &mut RecvStream) -> io::Result<T> {
    let mut len = [0; 4];
    tokio::io::AsyncReadExt::read_exact(r, &mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(invalid_data("frame over 16 KiB"));
    }
    let mut body = vec![0; len];
    tokio::io::AsyncReadExt::read_exact(r, &mut body).await?;
    serde_json::from_slice(&body).map_err(invalid_data)
}

/// Who may connect, and which streams they may open, from the synced looms.
#[derive(Debug, Clone, Default)]
pub struct Allowlist {
    looms: HashMap<String, LoomAllow>,
}

#[derive(Debug, Clone)]
struct LoomAllow {
    mode: Mode,
    peers: HashSet<EndpointId>,
    head: Option<EndpointId>,
    head_is_me: bool,
    /// `RuntimeLoom::is_split`: every lan loom and a split internet loom.
    split: bool,
}

pub type SharedAllowlist = Arc<RwLock<Allowlist>>;

impl Allowlist {
    /// `RuntimeLoom.peers` already leaves out this machine; a peer whose `nodeId` doesn't parse is
    /// never admitted.
    pub fn from_looms(looms: &[RuntimeLoom], my_machine_id: &str) -> Allowlist {
        let looms = looms
            .iter()
            .map(|loom| {
                let head_machine = loom.head.as_ref().map(|h| h.machine_id.as_str());
                let head = head_machine
                    .and_then(|m| loom.peers.iter().find(|p| p.machine_id == m))
                    .and_then(|p| p.node_id.parse().ok());
                let allow = LoomAllow {
                    mode: loom.network.into(),
                    peers: loom
                        .peers
                        .iter()
                        .filter_map(|p| p.node_id.parse().ok())
                        .collect(),
                    head,
                    head_is_me: head_machine == Some(my_machine_id),
                    split: loom.is_split(),
                };
                (loom.loom_id.clone(), allow)
            })
            .collect();
        Allowlist { looms }
    }

    /// `node` is a peer of some loom whose network is `mode`.
    pub fn admits_node(&self, mode: Mode, node: &EndpointId) -> bool {
        self.looms
            .values()
            .any(|loom| loom.mode == mode && loom.peers.contains(node))
    }

    /// A stream for `loom_id` on a connection of `mode`: `node` must be a peer of that loom, whose
    /// network must be `mode`. `ALPN_RPC` also needs a split loom (every lan loom, a split internet
    /// loom), a head other than this machine, and `node` to be that head.
    pub fn admits_stream(
        &self,
        mode: Mode,
        node: &EndpointId,
        alpn: &[u8],
        loom_id: &str,
    ) -> Result<(), &'static str> {
        let loom = self
            .looms
            .get(loom_id)
            .filter(|loom| loom.peers.contains(node))
            .ok_or(NOT_A_MEMBER_OF_LOOM)?;
        if loom.mode != mode {
            return Err(WRONG_MODE);
        }
        if alpn == ALPN_HTTP {
            return Ok(());
        }
        if alpn != ALPN_RPC {
            return Err(UNKNOWN_PROTOCOL);
        }
        if !loom.split {
            return Err(RPC_SPLIT_ONLY);
        }
        if loom.head_is_me {
            return Err(HEAD_IS_ME);
        }
        if loom.head != Some(*node) {
            return Err(NOT_THE_HEAD);
        }
        Ok(())
    }

    fn loom_mode(&self, loom_id: &str) -> Option<Mode> {
        self.looms.get(loom_id).map(|loom| loom.mode)
    }

    fn lan_only(&self, node: &EndpointId) -> bool {
        self.admits_node(Mode::Lan, node) && !self.admits_node(Mode::Internet, node)
    }
}

fn read(allow: &SharedAllowlist) -> RwLockReadGuard<'_, Allowlist> {
    allow.read().unwrap_or_else(PoisonError::into_inner)
}

/// Rejects a remote that is no peer of any synced loom (403). It reads the allowlist at handshake
/// time and holds nothing else.
#[derive(Debug)]
struct MemberGuard {
    allow: SharedAllowlist,
}

impl EndpointHooks for MemberGuard {
    async fn after_handshake<'a>(&'a self, conn: &'a Connection) -> AfterHandshakeOutcome {
        let remote = conn.remote_id();
        let admitted = {
            let allow = read(&self.allow);
            allow.admits_node(Mode::Lan, &remote) || allow.admits_node(Mode::Internet, &remote)
        };
        if admitted {
            AfterHandshakeOutcome::Accept
        } else {
            AfterHandshakeOutcome::Reject {
                error_code: CLOSE_NOT_A_MEMBER.into(),
                reason: NOT_A_MEMBER.as_bytes().to_vec(),
            }
        }
    }
}

/// Keeps lan-mode connections on LAN IPs: no relay URL or public address to dial, no relay or
/// non-LAN path (451, `is_lan_path_ip`), and a watcher for paths that open later.
#[derive(Debug)]
struct LanGuard {
    allow: SharedAllowlist,
    /// An internet loom is synced, so this endpoint has a relay.
    internet: bool,
}

impl LanGuard {
    /// Whether a connection with `remote` is lan-mode before any `Hello`, whatever its ALPN: RPC also
    /// carries split internet looms. Otherwise the first `Hello` decides (`Handler::admit`) or, on
    /// this machine's own dials, `Transport::connection`.
    fn applies(&self, remote: &EndpointId) -> bool {
        !self.internet || read(&self.allow).lan_only(remote)
    }
}

impl EndpointHooks for LanGuard {
    async fn before_connect<'a>(
        &'a self,
        remote_addr: &'a EndpointAddr,
        _alpn: &'a [u8],
    ) -> BeforeConnectOutcome {
        if self.applies(&remote_addr.id) && !is_lan_endpoint_addr(remote_addr) {
            BeforeConnectOutcome::Reject
        } else {
            BeforeConnectOutcome::Accept
        }
    }

    async fn after_handshake<'a>(&'a self, conn: &'a Connection) -> AfterHandshakeOutcome {
        if !self.applies(&conn.remote_id()) || guard_lan_paths(conn) {
            AfterHandshakeOutcome::Accept
        } else {
            AfterHandshakeOutcome::Reject {
                error_code: CLOSE_LAN_ONLY.into(),
                reason: LAN_ONLY.as_bytes().to_vec(),
            }
        }
    }
}

fn paths_are_lan(conn: &Connection) -> bool {
    conn.paths()
        .iter()
        .all(|path| path.is_ip() && is_lan_path(path.remote_addr()))
}

/// False when `conn` already has a relay or non-LAN path (`is_lan_path_ip`). Otherwise starts a watcher
/// that closes it (451) when one opens: noq's NAT traversal advertises every local address, whatever
/// mDNS published.
fn guard_lan_paths(conn: &Connection) -> bool {
    // Subscribe first: the stream sees only events sent after it was created.
    let events = conn.path_events();
    if !paths_are_lan(conn) {
        return false;
    }
    tokio::spawn(watch_lan_paths(events, conn.weak_handle()));
    true
}

async fn watch_lan_paths(mut events: PathEventStream, conn: WeakConnectionHandle) {
    let closed = conn.closed();
    tokio::pin!(closed);
    loop {
        let event = tokio::select! {
            event = events.next() => event,
            _ = &mut closed => return,
        };
        let lan = match event {
            None => return,
            Some(PathEvent::Opened { remote_addr, .. }) => is_lan_path(&remote_addr),
            Some(PathEvent::Lagged { .. }) => match conn.upgrade() {
                Some(conn) => paths_are_lan(&conn),
                None => return,
            },
            Some(_) => true,
        };
        if !lan {
            if let Some(conn) = conn.upgrade() {
                conn.close(CLOSE_LAN_ONLY.into(), LAN_ONLY.as_bytes());
            }
            return;
        }
    }
}

fn describe_path(remote: &TransportAddr, rtt: Option<Duration>) -> String {
    let rtt = match rtt {
        Some(rtt) => format!("{} ms", rtt.as_millis()),
        None => "?".to_owned(),
    };
    match remote {
        TransportAddr::Ip(addr) => format!("direct {addr} rtt {rtt}"),
        TransportAddr::Relay(url) => format!("relay {url} rtt {rtt}"),
        other => format!("{other:?} rtt {rtt}"),
    }
}

/// `(added, removed)`, each sorted.
fn addr_diff(old: &EndpointAddr, new: &EndpointAddr) -> (Vec<TransportAddr>, Vec<TransportAddr>) {
    (
        new.addrs.difference(&old.addrs).cloned().collect(),
        old.addrs.difference(&new.addrs).cloned().collect(),
    )
}

/// `+Ip 198.51.100.7:50123 -Ip 10.0.0.5:50123`, or `None` when the addresses are the same.
fn addr_change_line(old: &EndpointAddr, new: &EndpointAddr) -> Option<String> {
    fn entry(sign: char, addr: &TransportAddr) -> String {
        match addr {
            TransportAddr::Ip(addr) => format!("{sign}Ip {addr}"),
            TransportAddr::Relay(url) => format!("{sign}Relay {url}"),
            other => format!("{sign}{other:?}"),
        }
    }
    let (added, removed) = addr_diff(old, new);
    if added.is_empty() && removed.is_empty() {
        return None;
    }
    let added = added.iter().map(|addr| entry('+', addr));
    let removed = removed.iter().map(|addr| entry('-', addr));
    Some(added.chain(removed).collect::<Vec<_>>().join(" "))
}

/// `http to 1a2b3c4d5e` for a connection this machine dialled, `rpc from 1a2b3c4d5e` for one it took.
fn who(alpn: &[u8], node: EndpointId, dialled: bool) -> String {
    let protocol = if alpn == ALPN_RPC { "rpc" } else { "http" };
    let direction = if dialled { "to" } else { "from" };
    format!("{protocol} {direction} {}", node.fmt_short())
}

/// One line for a new connection, one for its selected path, then one per change of it.
fn log_connection(conn: &Connection, who: String) {
    // Subscribe first: the stream sees only events sent after it was created.
    let events = conn.path_events();
    let paths: Vec<String> = conn
        .paths()
        .iter()
        .map(|path| describe_path(path.remote_addr(), Some(path.rtt())))
        .collect();
    log::info!("iroh {who}: paths {}", paths.join(", "));
    // The first selection happens before `connect` returns, so no event reports it.
    if let Some(path) = conn.paths().iter().find(|path| path.is_selected()) {
        let selected = describe_path(path.remote_addr(), Some(path.rtt()));
        log::info!("iroh {who}: selected {selected}");
    }
    tokio::spawn(log_paths(who, events, conn.weak_handle()));
}

/// Ends with the connection.
async fn log_paths(who: String, mut events: PathEventStream, conn: WeakConnectionHandle) {
    while let Some(event) = events.next().await {
        let rtt = |id| conn.upgrade().and_then(|conn| conn.rtt(id));
        match event {
            PathEvent::Selected {
                id, remote_addr, ..
            } => log::info!(
                "iroh {who}: selected {}",
                describe_path(&remote_addr, rtt(id))
            ),
            PathEvent::Opened {
                id, remote_addr, ..
            } => log::debug!(
                "iroh {who}: opened {}",
                describe_path(&remote_addr, rtt(id))
            ),
            PathEvent::Closed {
                id, remote_addr, ..
            } => log::debug!(
                "iroh {who}: closed {}",
                describe_path(&remote_addr, rtt(id))
            ),
            _ => {}
        }
    }
}

/// Ends when the endpoint's last handle goes, not when it closes.
async fn log_addrs(mut addrs: impl Watcher<Value = EndpointAddr>) {
    let mut old = addrs.get();
    while let Ok(new) = addrs.updated().await {
        if let Some(change) = addr_change_line(&old, &new) {
            log::info!("iroh address: {change}");
        }
        old = new;
    }
}

fn net_report_line(report: &NetReport) -> String {
    let relay = match &report.preferred_relay {
        Some(url) => {
            let latency = report
                .relay_latency
                .iter()
                .filter(|(_, relay, _)| *relay == url)
                .map(|(_, _, latency)| latency)
                .min();
            match latency {
                Some(latency) => format!("Some({url}) {} ms", latency.as_millis()),
                None => format!("Some({url})"),
            }
        }
        None => "None".to_owned(),
    };
    format!(
        "udp_v4 {}, global_v4 {:?}, mapping varies by dest {:?}, relay {relay}",
        report.udp_v4,
        report.global_v4,
        report.mapping_varies_by_dest()
    )
}

/// Ends when the endpoint's last handle goes, not when it closes.
async fn log_net_reports(mut reports: impl Watcher<Value = Option<NetReport>>) {
    while let Ok(report) = reports.updated().await {
        if let Some(report) = report {
            log::info!("iroh net report: {}", net_report_line(&report));
        }
    }
}

/// Whether this machine's own dial must start the lan path guard itself: a lan dial on an
/// internet-bound endpoint, whose hooks skip a remote that is also in an internet loom (RPC included,
/// for split internet looms). A lan-only endpoint's hooks already guard every connection.
fn dial_needs_path_guard(mode: Mode, internet: bool) -> bool {
    mode == Mode::Lan && internet
}

/// With no internet loom synced, only LAN IPs may connect; with one, relay and public addresses are
/// how internet peers arrive, and the per-connection checks protect lan traffic.
fn incoming_outcome(addr: &IncomingAddr, internet: bool) -> IncomingFilterOutcome {
    if internet {
        return IncomingFilterOutcome::Accept;
    }
    match addr {
        IncomingAddr::Ip(s) if is_lan_addr(s.ip()) => IncomingFilterOutcome::Accept,
        _ => IncomingFilterOutcome::Reject,
    }
}

/// One QUIC bi-stream, as a tokio stream. Shutting it down finishes the send side.
///
/// The trait calls are spelled out: noq's inherent `poll_write` returns its own error type.
pub struct BiStream {
    pub send: SendStream,
    pub recv: RecvStream,
}

impl AsyncRead for BiStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        AsyncRead::poll_read(Pin::new(&mut self.recv), cx, buf)
    }
}

impl AsyncWrite for BiStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        AsyncWrite::poll_write(Pin::new(&mut self.send), cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        AsyncWrite::poll_flush(Pin::new(&mut self.send), cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        AsyncWrite::poll_shutdown(Pin::new(&mut self.send), cx)
    }
}

/// What this machine does with the streams peers open to it, once the transport's checks passed.
pub trait Inbound: Send + Sync + 'static {
    /// An `ALPN_RPC` stream from the loom's head. The impl calls `accept_hello` before it pipes; an
    /// `Err(reason)` before any byte means refused, and the head sees `Refused("Not serving")`.
    fn rpc(
        &self,
        loom_id: String,
        hello: Hello,
        s: BiStream,
    ) -> BoxFuture<'static, Result<(), String>>;
    /// An `ALPN_HTTP` stream; the transport has already replied `Ok`.
    fn http(
        &self,
        mode: Mode,
        loom_id: String,
        peer: EndpointId,
        s: BiStream,
    ) -> BoxFuture<'static, ()>;
}

/// Answers an RPC stream's `Hello` with `Ok`. The RPC client speaks first, so this can't wait for a byte.
pub async fn accept_hello(s: &mut BiStream) -> io::Result<()> {
    write_frame(&mut s.send, &HelloReply::Ok).await
}

async fn refuse(s: &mut BiStream, reason: &str) {
    let reply = HelloReply::Refused {
        reason: reason.into(),
    };
    let _ = write_frame(&mut s.send, &reply).await;
    let _ = s.send.finish();
}

/// A peer to dial: its `nodeId` and, when presence has one, its published address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerAddr {
    pub node_id: EndpointId,
    pub addr: Option<EndpointAddr>,
}

impl PeerAddr {
    pub fn from_peer(p: &Peer) -> anyhow::Result<PeerAddr> {
        let node_id: EndpointId = p
            .node_id
            .parse()
            .map_err(|e| anyhow::anyhow!("node id of machine {}: {e}", p.machine_id))?;
        let addr = match p.node_addr.as_deref() {
            None => None,
            Some(json) => {
                let addr: EndpointAddr = serde_json::from_str(json)?;
                anyhow::ensure!(
                    addr.id == node_id,
                    "nodeAddr of machine {} is another node's",
                    p.machine_id
                );
                Some(addr)
            }
        };
        Ok(PeerAddr { node_id, addr })
    }
}

/// The selected path of this machine's RPC connection to a peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerLink {
    Direct {
        rtt_ms: u32,
    },
    Relay {
        rtt_ms: u32,
    },
    /// No connection, or no selected path on it.
    Unknown,
}

impl PeerLink {
    /// Direct 0, relay 1, unknown 2: lower is better.
    pub fn class(self) -> u8 {
        match self {
            PeerLink::Direct { .. } => 0,
            PeerLink::Relay { .. } => 1,
            PeerLink::Unknown => 2,
        }
    }

    /// 0 for `Unknown`.
    pub fn rtt_ms(self) -> u32 {
        match self {
            PeerLink::Direct { rtt_ms } | PeerLink::Relay { rtt_ms } => rtt_ms,
            PeerLink::Unknown => 0,
        }
    }
}

impl fmt::Display for PeerLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PeerLink::Direct { rtt_ms } => write!(f, "direct {rtt_ms} ms"),
            PeerLink::Relay { rtt_ms } => write!(f, "relay {rtt_ms} ms"),
            PeerLink::Unknown => f.write_str("unknown"),
        }
    }
}

/// `selected` is the selected path's `(is_ip, rtt)`.
fn link_of(selected: Option<(bool, Duration)>) -> PeerLink {
    let Some((is_ip, rtt)) = selected else {
        return PeerLink::Unknown;
    };
    let rtt_ms = u32::try_from(rtt.as_millis()).unwrap_or(u32::MAX);
    if is_ip {
        PeerLink::Direct { rtt_ms }
    } else {
        PeerLink::Relay { rtt_ms }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OpenError {
    /// The peer's checks refused the stream or the connection.
    #[error("refused: {0}")]
    Refused(String),
    /// This machine's lan guard: a lan peer's address isn't LAN-only, or a path left the LAN.
    #[error("blocked by the lan guard")]
    Guard,
    #[error("{0}")]
    Connect(String),
}

/// A loopback port whose every TCP connection is piped over a fresh `ALPN_RPC` stream to one worker.
/// Dropping it stops the listener and every pipe.
#[derive(Debug)]
pub struct LocalTunnel {
    pub port: u16,
    task: JoinHandle<()>,
}

impl Drop for LocalTunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A hold that lived this long redials at once when it drops.
const HOLD_STABLE: Duration = Duration::from_secs(60);

/// The wait before a hold's next dial, after `failures` short-lived or failed dials in a row.
fn hold_delay(failures: u32) -> Duration {
    match failures {
        0 => Duration::ZERO,
        // 2, 4, 8, 16, 32, then the cap. `min` keeps the shift in range however long the head is away.
        n => Duration::from_secs((1u64 << n.min(6)).min(60)),
    }
}

/// The count `hold_delay` takes after a connection that lived `lived`: a stable hold starts over.
fn next_failures(failures: u32, lived: Duration) -> u32 {
    if lived >= HOLD_STABLE {
        0
    } else {
        failures.saturating_add(1)
    }
}

/// How a hold's last dial went. A refused dial passes through `Held` for an instant: the head's
/// rejection shows at the close, not at the dial.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HoldState {
    Connecting,
    Held,
    Refused(String),
    Failed(String),
}

/// A stream-less client connection to a loom's head, redialled until this is dropped. Dropping it
/// stops the redials and nothing else: the cached connection stays, so a chat on it isn't cut.
#[derive(Debug)]
pub struct HeadHold {
    task: JoinHandle<()>,
    state: watch::Receiver<HoldState>,
}

impl HeadHold {
    pub fn state(&self) -> HoldState {
        self.state.borrow().clone()
    }

    pub fn watch(&self) -> watch::Receiver<HoldState> {
        self.state.clone()
    }
}

impl Drop for HeadHold {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Pipes `s` both ways to `127.0.0.1:port` until either side closes.
pub async fn pipe_to_local(s: BiStream, port: u16) -> io::Result<()> {
    let tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
    pipe(tcp, s).await
}

async fn pipe(mut tcp: TcpStream, mut s: BiStream) -> io::Result<()> {
    tcp.set_nodelay(true)?;
    tokio::io::copy_bidirectional(&mut tcp, &mut s).await?;
    Ok(())
}

/// Bumped by `Transport::revalidate`: every live accepted connection and stream checks the allowlist
/// again.
type Revalidations = Arc<watch::Sender<u64>>;

/// Accepts every stream of a connection and runs the per-stream checks, again on every revalidation.
#[derive(Clone)]
struct Handler {
    allow: SharedAllowlist,
    inbound: Arc<dyn Inbound>,
    revalidations: Revalidations,
}

impl fmt::Debug for Handler {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Handler").finish_non_exhaustive()
    }
}

impl ProtocolHandler for Handler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        log_connection(&conn, who(conn.alpn(), conn.remote_id(), false));
        // Every connection, RPC or HTTP, takes the mode of its first admitted `Hello`.
        let mode = Arc::new(Mutex::new(None));
        let mut revalidated = self.revalidations.subscribe();
        loop {
            tokio::select! {
                accepted = conn.accept_bi() => {
                    let Ok((send, recv)) = accepted else {
                        break;
                    };
                    let s = BiStream { send, recv };
                    tokio::spawn(self.clone().serve_stream(conn.clone(), mode.clone(), s));
                }
                changed = revalidated.changed() => {
                    if changed.is_err() {
                        // The transport is gone; the endpoint closes with it.
                        break;
                    }
                    if !self.admits_conn(&conn, &mode) {
                        conn.close(CLOSE_NOT_A_MEMBER.into(), NOT_A_MEMBER.as_bytes());
                        break;
                    }
                }
            }
        }
        Ok(())
    }
}

impl Handler {
    async fn serve_stream(self, conn: Connection, mode: Arc<Mutex<Option<Mode>>>, mut s: BiStream) {
        // Before the checks, so a revalidation during them is seen afterwards.
        let revalidated = self.revalidations.subscribe();
        let hello: Hello = match tokio::time::timeout(HELLO_TIMEOUT, read_frame(&mut s.recv)).await
        {
            Ok(Ok(hello)) => hello,
            _ => return refuse(&mut s, BAD_HELLO).await,
        };
        let mode = match self.admit(&conn, &mode, &hello) {
            Ok(mode) => mode,
            Err(reason) => return refuse(&mut s, reason).await,
        };
        let loom_id = hello.loom_id.clone();
        let work = async {
            if conn.alpn() == ALPN_HTTP {
                if accept_hello(&mut s).await.is_ok() {
                    self.inbound
                        .http(mode, hello.loom_id, conn.remote_id(), s)
                        .await;
                }
            } else {
                // The impl owns the stream: when it drops it unanswered, the head reads the stream's
                // end as `Refused(NOT_SERVING)`.
                if let Err(reason) = self.inbound.rpc(loom_id.clone(), hello, s).await {
                    log::debug!("rpc stream for loom {loom_id} refused: {reason}");
                }
            }
        };
        self.while_admitted(&conn, mode, &loom_id, revalidated, work)
            .await;
    }

    /// Runs `work` until it ends, or until a revalidation finds the stream no longer admitted: then
    /// `work` (with the stream and whatever it pipes to) is dropped.
    async fn while_admitted(
        &self,
        conn: &Connection,
        mode: Mode,
        loom_id: &str,
        mut revalidated: watch::Receiver<u64>,
        work: impl Future<Output = ()>,
    ) {
        tokio::pin!(work);
        loop {
            tokio::select! {
                () = &mut work => return,
                changed = revalidated.changed() => {
                    if changed.is_err() {
                        return work.await;
                    }
                    let admitted =
                        read(&self.allow).admits_stream(mode, &conn.remote_id(), conn.alpn(), loom_id);
                    if let Err(reason) = admitted {
                        log::info!(
                            "loom {loom_id}: ended a stream from {}: {reason}",
                            conn.remote_id()
                        );
                        return;
                    }
                }
            }
        }
    }

    /// The connection's remote is still a peer of some loom in the connection's mode (either mode
    /// before its first `Hello`).
    fn admits_conn(&self, conn: &Connection, mode: &Mutex<Option<Mode>>) -> bool {
        let fixed = *mode.lock().unwrap_or_else(PoisonError::into_inner);
        let remote = conn.remote_id();
        let allow = read(&self.allow);
        match fixed {
            Some(mode) => allow.admits_node(mode, &remote),
            None => {
                allow.admits_node(Mode::Lan, &remote) || allow.admits_node(Mode::Internet, &remote)
            }
        }
    }

    /// The stream's checks; on success, the connection's mode.
    fn admit(
        &self,
        conn: &Connection,
        fixed: &Mutex<Option<Mode>>,
        hello: &Hello,
    ) -> Result<Mode, &'static str> {
        let (remote, alpn) = (conn.remote_id(), conn.alpn());
        let mut fixed = fixed.lock().unwrap_or_else(PoisonError::into_inner);
        let mode = {
            let allow = read(&self.allow);
            let mode = match *fixed {
                Some(mode) => mode,
                None => allow
                    .loom_mode(&hello.loom_id)
                    .ok_or(NOT_A_MEMBER_OF_LOOM)?,
            };
            allow.admits_stream(mode, &remote, alpn, &hello.loom_id)?;
            mode
        };
        if alpn == ALPN_RPC && hello.engine != ENGINE_BUILD {
            return Err(ENGINE_MISMATCH);
        }
        if fixed.is_none() {
            if mode == Mode::Lan && !guard_lan_paths(conn) {
                conn.close(CLOSE_LAN_ONLY.into(), LAN_ONLY.as_bytes());
                return Err(LAN_ONLY);
            }
            *fixed = Some(mode);
        }
        Ok(mode)
    }
}

/// The open connection a stream to `(node, alpn, mode)` reuses.
type ConnKey = (EndpointId, &'static [u8], Mode);

#[derive(Default)]
struct Bound {
    lan: bool,
    internet: bool,
    endpoint: Option<Endpoint>,
}

struct Inner {
    secret: SecretKey,
    allow: SharedAllowlist,
    inbound: Arc<dyn Inbound>,
    relay: RelayUrl,
    /// Held across a rebuild, so `set_modes` calls run one at a time.
    router: tokio::sync::Mutex<Option<Router>>,
    bound: Mutex<Bound>,
    conns: Mutex<HashMap<ConnKey, Connection>>,
    revalidations: Revalidations,
    /// The endpoint binds without IP transports (`Transport::start_relay_only`).
    #[cfg(any(test, feature = "test-harness"))]
    relay_only: bool,
}

impl Inner {
    fn bound(&self) -> MutexGuard<'_, Bound> {
        self.bound.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn conns(&self) -> MutexGuard<'_, HashMap<ConnKey, Connection>> {
        self.conns.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// This machine's iroh endpoint (at most one, with the machine's key), bound for the modes of the
/// synced looms. Cheap to clone.
#[derive(Clone)]
pub struct Transport {
    inner: Arc<Inner>,
}

impl Transport {
    /// Binds nothing yet: `set_modes` does.
    pub async fn start(
        secret: SecretKey,
        allow: SharedAllowlist,
        inbound: Arc<dyn Inbound>,
    ) -> anyhow::Result<Transport> {
        Ok(Transport::new(secret, allow, inbound, iroh_relay_url()))
    }

    /// `start` with a fixed relay URL.
    #[cfg(any(test, feature = "test-harness"))]
    pub async fn start_with_relay(
        secret: SecretKey,
        allow: SharedAllowlist,
        inbound: Arc<dyn Inbound>,
        relay: RelayUrl,
    ) -> anyhow::Result<Transport> {
        Ok(Transport::new(secret, allow, inbound, relay))
    }

    /// `start_with_relay` on an endpoint without IP transports: every path to it goes through the
    /// relay, as when hole punching fails.
    #[cfg(any(test, feature = "test-harness"))]
    pub async fn start_relay_only(
        secret: SecretKey,
        allow: SharedAllowlist,
        inbound: Arc<dyn Inbound>,
        relay: RelayUrl,
    ) -> anyhow::Result<Transport> {
        let mut transport = Transport::new(secret, allow, inbound, relay);
        Arc::get_mut(&mut transport.inner)
            .expect("a new transport has one handle")
            .relay_only = true;
        Ok(transport)
    }

    fn new(
        secret: SecretKey,
        allow: SharedAllowlist,
        inbound: Arc<dyn Inbound>,
        relay: RelayUrl,
    ) -> Transport {
        Transport {
            inner: Arc::new(Inner {
                secret,
                allow,
                inbound,
                relay,
                router: tokio::sync::Mutex::new(None),
                bound: Mutex::new(Bound::default()),
                conns: Mutex::new(HashMap::new()),
                revalidations: Arc::new(watch::Sender::new(0)),
                #[cfg(any(test, feature = "test-harness"))]
                relay_only: false,
            }),
        }
    }

    #[cfg(any(test, feature = "test-harness"))]
    pub fn endpoint(&self) -> Option<Endpoint> {
        self.inner.bound().endpoint.clone()
    }

    /// Rebinds the endpoint when the pair changes: the old one closes (its connections drop) and
    /// `(false, false)` leaves none.
    pub async fn set_modes(&self, lan: bool, internet: bool) -> anyhow::Result<()> {
        let mut router = self.inner.router.lock().await;
        {
            let bound = self.inner.bound();
            if (bound.lan, bound.internet) == (lan, internet) {
                return Ok(());
            }
        }
        *self.inner.bound() = Bound::default();
        self.inner.conns().clear();
        if let Some(old) = router.take()
            && let Err(e) = old.shutdown().await
        {
            log::warn!("closing the iroh endpoint: {e}");
        }
        if lan || internet {
            let new = self.bind(lan, internet).await?;
            *self.inner.bound() = Bound {
                lan,
                internet,
                endpoint: Some(new.endpoint().clone()),
            };
            *router = Some(new);
        }
        Ok(())
    }

    async fn bind(&self, lan: bool, internet: bool) -> anyhow::Result<Router> {
        let inner = &self.inner;
        // iroh's builder keeps its 5 s keep-alive; only the idle timeout goes up.
        let quic = QuicTransportConfig::builder()
            .max_idle_timeout(Some(
                IdleTimeout::try_from(MAX_IDLE).expect("60 s fits a QUIC VarInt"),
            ))
            .build();
        let mut builder = Endpoint::builder(presets::Minimal)
            .secret_key(inner.secret.clone())
            .transport_config(quic)
            .alpns(vec![ALPN_RPC.to_vec(), ALPN_HTTP.to_vec()])
            // Hooks run in install order and the first rejection wins: a non-member gets 403.
            .hooks(MemberGuard {
                allow: inner.allow.clone(),
            })
            .hooks(LanGuard {
                allow: inner.allow.clone(),
                internet,
            })
            .relay_mode(if internet {
                RelayMode::custom([inner.relay.clone()])
            } else {
                RelayMode::Disabled
            });
        if !internet {
            builder = builder.portmapper_config(PortmapperConfig::Disabled);
        }
        if lan {
            // Publish only LAN IPs: no relay URL, no VPN or public addresses.
            let lan_ips = AddrFilter::new(|addrs| {
                Cow::Owned(
                    addrs
                        .iter()
                        .filter(|a| is_lan_transport(a))
                        .cloned()
                        .collect(),
                )
            });
            builder = builder.address_lookup(
                MdnsAddressLookup::builder()
                    .service_name(MDNS_SERVICE)
                    .addr_filter(lan_ips),
            );
        }
        #[cfg(any(test, feature = "test-harness"))]
        if inner.relay_only {
            builder = builder.clear_ip_transports();
        }
        // Never await `online()` here: with the relay disabled it never returns.
        let endpoint = builder.bind().await?;
        tokio::spawn(log_addrs(endpoint.watch_addr()));
        tokio::spawn(log_net_reports(endpoint.net_report()));
        let handler = Handler {
            allow: inner.allow.clone(),
            inbound: inner.inbound.clone(),
            revalidations: inner.revalidations.clone(),
        };
        Ok(Router::builder(endpoint)
            .incoming_filter(Arc::new(move |incoming: &Incoming| {
                incoming_outcome(&incoming.remote_addr(), internet)
            }))
            .accept(ALPN_RPC, handler.clone())
            .accept(ALPN_HTTP, handler)
            .spawn())
    }

    /// Applies the allowlist, as it is now, to what is already open: a connection whose remote is no
    /// longer a peer in its mode closes (403), and a stream it no longer admits ends (an RPC stream
    /// from a former head, a stream for a loom its sender left). Call it after every allowlist write.
    pub fn revalidate(&self) {
        {
            let allow = read(&self.inner.allow);
            self.inner.conns().retain(|(node, _, mode), conn| {
                let admitted = allow.admits_node(*mode, node);
                if !admitted {
                    conn.close(CLOSE_NOT_A_MEMBER.into(), NOT_A_MEMBER.as_bytes());
                }
                admitted
            });
        }
        self.inner
            .revalidations
            .send_modify(|n| *n = n.wrapping_add(1));
    }

    /// `serde_json` of this machine's `EndpointAddr` while an internet loom is synced, for presence.
    /// Right after a bind it may lack the relay URL until the relay connects.
    pub fn internet_addr(&self) -> Option<String> {
        let bound = self.inner.bound();
        if !bound.internet {
            return None;
        }
        Some(addr_json(bound.endpoint.as_ref()?.addr()))
    }

    /// A stream to `peer` that its checks accepted. Streams to one `(peer, alpn, mode)` share a
    /// connection; a remote in both a lan and an internet loom gets one connection per mode.
    pub async fn open(
        &self,
        mode: Mode,
        peer: &PeerAddr,
        alpn: &'static [u8],
        hello: &Hello,
    ) -> Result<BiStream, OpenError> {
        let conn = self.connection(mode, peer, alpn).await?;
        let timeout = reply_timeout(mode, alpn);
        match tokio::time::timeout(timeout, open_stream(&conn, hello)).await {
            Ok(opened) => opened,
            Err(_) => Err(OpenError::Connect(format!(
                "no reply within {} s",
                timeout.as_secs()
            ))),
        }
    }

    async fn connection(
        &self,
        mode: Mode,
        peer: &PeerAddr,
        alpn: &'static [u8],
    ) -> Result<Connection, OpenError> {
        let (endpoint, internet) = {
            let bound = self.inner.bound();
            let on = match mode {
                Mode::Lan => bound.lan,
                Mode::Internet => bound.internet,
            };
            match &bound.endpoint {
                Some(endpoint) if on => (endpoint.clone(), bound.internet),
                _ => return Err(OpenError::Connect("mode off".into())),
            }
        };
        let key = (peer.node_id, alpn, mode);
        if let Some(conn) = self.cached(&key) {
            return Ok(conn);
        }
        // The address always carries `peer.node_id`: iroh dials whatever id the address names.
        let addr = match (mode, &peer.addr) {
            (Mode::Lan, Some(addr)) if !is_lan_endpoint_addr(addr) => return Err(OpenError::Guard),
            (_, Some(addr)) => EndpointAddr::from_parts(peer.node_id, addr.addrs.iter().cloned()),
            // By id: mDNS finds it.
            (Mode::Lan, None) => EndpointAddr::new(peer.node_id),
            (Mode::Internet, None) => {
                EndpointAddr::new(peer.node_id).with_relay_url(self.inner.relay.clone())
            }
        };
        let timeout = dial_timeout(mode);
        let conn = match tokio::time::timeout(timeout, endpoint.connect(addr, alpn)).await {
            Ok(Ok(conn)) => conn,
            Ok(Err(e)) => return Err(connect_error(e)),
            Err(_) => {
                return Err(OpenError::Connect(format!(
                    "no connection within {} s",
                    timeout.as_secs()
                )));
            }
        };
        if dial_needs_path_guard(mode, internet) && !guard_lan_paths(&conn) {
            conn.close(CLOSE_LAN_ONLY.into(), LAN_ONLY.as_bytes());
            return Err(OpenError::Guard);
        }
        self.inner.conns().insert(key, conn.clone());
        log_connection(&conn, who(alpn, peer.node_id, true));
        Ok(conn)
    }

    /// Each open connection to `node` in `mode` that this machine dialled (any ALPN): its
    /// `stable_id` and the remote address of each of its paths. Empty when there is none.
    #[cfg(any(test, feature = "test-harness"))]
    pub fn conn_paths(&self, node: EndpointId, mode: Mode) -> Vec<(usize, Vec<TransportAddr>)> {
        self.inner
            .conns()
            .iter()
            .filter(|((id, _, m), conn)| *id == node && *m == mode && conn.close_reason().is_none())
            .map(|(_, conn)| {
                let paths = conn
                    .paths()
                    .iter()
                    .map(|path| path.remote_addr().clone())
                    .collect();
                (conn.stable_id(), paths)
            })
            .collect()
    }

    /// The cached connection to `node`, unless it has closed.
    #[cfg(any(test, feature = "test-harness"))]
    pub fn connection_to(
        &self,
        node: EndpointId,
        alpn: &'static [u8],
        mode: Mode,
    ) -> Option<Connection> {
        self.cached(&(node, alpn, mode))
    }

    /// The cached connection, unless it has closed.
    fn cached(&self, key: &ConnKey) -> Option<Connection> {
        let mut conns = self.inner.conns();
        match conns.get(key) {
            Some(conn) if conn.close_reason().is_none() => Some(conn.clone()),
            Some(_) => {
                conns.remove(key);
                None
            }
            None => None,
        }
    }

    /// An RPC connection to `peer` with no stream: it shares the key `rpc_tunnel` uses, so the tunnels
    /// reuse it, and a client connection starts hole-punching rounds from this side.
    pub async fn dial(&self, mode: Mode, peer: &PeerAddr) -> Result<(), OpenError> {
        self.connection(mode, peer, ALPN_RPC).await.map(|_| ())
    }

    /// The selected path of the cached RPC connection to `node`, as it reads right now.
    pub fn link(&self, mode: Mode, node: EndpointId) -> PeerLink {
        let selected = self.cached(&(node, ALPN_RPC, mode)).and_then(|conn| {
            conn.paths()
                .iter()
                .find(|path| path.is_selected())
                .map(|path| (path.is_ip(), path.rtt()))
        });
        link_of(selected)
    }

    /// The RPC connection to `node` is cached and open.
    pub fn rpc_open(&self, mode: Mode, node: EndpointId) -> bool {
        self.cached(&(node, ALPN_RPC, mode)).is_some()
    }

    /// A loopback port tunnelled to the worker `peer` over a `mode` connection (a lan loom's, or a
    /// split internet loom's): every accepted TCP connection gets a fresh `ALPN_RPC` stream with
    /// `hello` (re-dialing when the connection dropped). The first stream opens here, so a refusal
    /// surfaces as this call's error (an `OpenError`).
    pub async fn rpc_tunnel(
        &self,
        mode: Mode,
        peer: &PeerAddr,
        hello: Hello,
    ) -> anyhow::Result<LocalTunnel> {
        let first = self.open(mode, peer, ALPN_RPC, &hello).await?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let serve = self
            .clone()
            .serve_tunnel(mode, listener, peer.clone(), hello, first);
        let task = tokio::spawn(serve);
        Ok(LocalTunnel { port, task })
    }

    async fn serve_tunnel(
        self,
        mode: Mode,
        listener: TcpListener,
        peer: PeerAddr,
        hello: Hello,
        first: BiStream,
    ) {
        let mut first = Some(first);
        // Dropped with this task, which aborts every pipe.
        let mut pipes = JoinSet::new();
        loop {
            let tcp = match listener.accept().await {
                Ok((tcp, _)) => tcp,
                Err(e) => {
                    log::warn!("rpc tunnel to {}: {e}", peer.node_id);
                    return;
                }
            };
            let s = match first.take() {
                Some(s) => s,
                None => match self.open(mode, &peer, ALPN_RPC, &hello).await {
                    Ok(s) => s,
                    Err(e) => {
                        log::warn!("rpc tunnel to {}: {e}", peer.node_id);
                        continue;
                    }
                },
            };
            pipes.spawn(pipe(tcp, s));
            while pipes.try_join_next().is_some() {}
        }
    }

    /// A client connection to `peer`, the loom's head, kept open and redialled until the hold is
    /// dropped: iroh starts hole-punching rounds only from a client connection, and it applies the
    /// path they open to the head's own RPC connection.
    pub fn hold(&self, peer: PeerAddr, loom_id: String) -> HeadHold {
        // The address is kept for good, and a head's first `nodeAddr` can lack its relay URL
        // (`internet_addr`): with IPs alone it may never reach the head.
        let peer = PeerAddr {
            node_id: peer.node_id,
            addr: peer
                .addr
                .map(|addr| addr.with_relay_url(self.inner.relay.clone())),
        };
        let (state, watch) = watch::channel(HoldState::Connecting);
        let task = tokio::spawn(self.clone().run_hold(peer, loom_id, state));
        HeadHold { task, state: watch }
    }

    async fn run_hold(self, peer: PeerAddr, loom_id: String, state: watch::Sender<HoldState>) {
        let short = peer.node_id.fmt_short();
        let mut failures = 0u32;
        let mut warned = None;
        loop {
            state.send_replace(HoldState::Connecting);
            let failure = match self.connection(Mode::Internet, &peer, ALPN_HTTP).await {
                Ok(conn) => {
                    state.send_replace(HoldState::Held);
                    log::info!("loom {loom_id}: holding a connection to head {short}");
                    let opened = Instant::now();
                    let reason = conn.closed().await;
                    // The close reason's bytes are the peer's: escaped, so they can't forge a log line.
                    log::info!(
                        "loom {loom_id}: the hold on head {short} closed: {}",
                        reason.to_string().escape_debug()
                    );
                    failures = next_failures(failures, opened.elapsed());
                    // The head's 403 surfaces here: its rejection leaves `connect` `Ok`.
                    connection_error(reason)
                }
                Err(e) => {
                    failures = failures.saturating_add(1);
                    e
                }
            };
            let now = match failure {
                OpenError::Refused(reason) => HoldState::Refused(reason),
                other => HoldState::Failed(other.to_string()),
            };
            if warned.as_ref() != Some(&now) {
                log::warn!("loom {loom_id}: holding head {short}: {now:?}");
                warned = Some(now.clone());
            }
            state.send_replace(now);
            tokio::time::sleep(hold_delay(failures)).await;
        }
    }
}

/// Sends `hello` on a new stream and reads the reply.
async fn open_stream(conn: &Connection, hello: &Hello) -> Result<BiStream, OpenError> {
    let (mut send, mut recv) = conn.open_bi().await.map_err(connection_error)?;
    write_frame(&mut send, hello)
        .await
        .map_err(|e| stream_error(conn, e))?;
    match read_frame(&mut recv).await {
        Ok(HelloReply::Ok) => Ok(BiStream { send, recv }),
        Ok(HelloReply::Refused { reason }) => Err(OpenError::Refused(reason)),
        Err(e) => Err(stream_error(conn, e)),
    }
}

/// The remote's 403/451 close usually surfaces here, on the first read, not in `connect`. A stream
/// that ends before any reply was dropped unanswered by the remote's `Inbound::rpc`.
fn stream_error(conn: &Connection, e: io::Error) -> OpenError {
    if let Some(reason) = conn.close_reason() {
        return connection_error(reason);
    }
    if e.kind() == io::ErrorKind::UnexpectedEof {
        return OpenError::Refused(NOT_SERVING.into());
    }
    OpenError::Connect(e.to_string())
}

fn connection_error(e: ConnectionError) -> OpenError {
    match e {
        ConnectionError::ApplicationClosed(close)
            if [CLOSE_NOT_A_MEMBER, CLOSE_LAN_ONLY]
                .map(u64::from)
                .contains(&close.error_code.into_inner()) =>
        {
            OpenError::Refused(String::from_utf8_lossy(&close.reason).into_owned())
        }
        other => OpenError::Connect(other.to_string()),
    }
}

fn connect_error(e: ConnectError) -> OpenError {
    match e {
        ConnectError::Connect {
            source: ConnectWithOptsError::LocallyRejected { .. },
            ..
        }
        | ConnectError::Connecting {
            source: ConnectingError::LocallyRejected { .. },
            ..
        } => OpenError::Guard,
        ConnectError::Connecting {
            source: ConnectingError::ConnectionError { source, .. },
            ..
        }
        | ConnectError::Connection { source, .. } => connection_error(source),
        other => OpenError::Connect(other.to_string()),
    }
}

/// `serde_json` of `addr` within the RTDB's `nodeAddr` limit: drops `Ip` entries, IPv6 first, until it
/// fits. The relay entry always stays.
fn addr_json(mut addr: EndpointAddr) -> String {
    loop {
        let json = serde_json::to_string(&addr).expect("an EndpointAddr serialises");
        if json.len() <= NODE_ADDR_MAX {
            return json;
        }
        let ip = |v6: bool| {
            addr.addrs
                .iter()
                .find(|a| matches!(a, TransportAddr::Ip(s) if s.is_ipv6() == v6))
                .cloned()
        };
        match ip(true).or_else(|| ip(false)) {
            Some(drop) => {
                addr.addrs.remove(&drop);
            }
            None => return json,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::{HeadRef, Layout, ModelConfig, RunWhen};
    use std::net::SocketAddr;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn is_lan_addr_table() {
        let table = [
            ("10.0.0.1", true),
            ("172.16.0.1", true),
            ("172.32.0.1", false),
            ("192.168.0.1", true),
            ("169.254.1.1", true),
            ("127.0.0.1", true),
            ("100.64.0.1", false),
            ("8.8.8.8", false),
            ("fd00::1", true),
            ("fe80::1", true),
            ("::1", true),
            ("2001:db8::1", false),
        ];
        for (addr, lan) in table {
            assert_eq!(is_lan_addr(ip(addr)), lan, "{addr}");
        }
        assert!(is_lan_addr(ip("::ffff:192.168.1.5")));
        assert!(!is_lan_addr(ip("::ffff:8.8.8.8")));
    }

    fn iface(name: &str, tunnel: bool, nets: &[&str]) -> LocalIface {
        LocalIface {
            names: vec![name.into()],
            up: true,
            loopback: false,
            tunnel,
            ipv6: nets.iter().map(|net| net.parse().unwrap()).collect(),
        }
    }

    #[test]
    fn lan_path_admits_global_ipv6_only_inside_an_on_link_prefix() {
        let ifaces = [
            // A dual-stack Wi-Fi with SLAAC: a global /64 beside the link-local one.
            iface("en0", false, &["fe80::1/64", "2a01:5a8:80f:3772::f901/64"]),
            // VPNs and tunnels: their prefixes never count, by flag or by name.
            iface("utun3", true, &["2001:db8:aaaa::2/64"]),
            iface("tailscale0", false, &["2001:db8:bbbb::5/64"]),
            iface("wg0", false, &["2001:db8:cccc::5/64"]),
            // A bogus /0 must not make the whole internet on-link.
            iface("en7", false, &["2001:db8:dddd::1/0"]),
            // Not running.
            LocalIface {
                up: false,
                ..iface("en8", false, &["2001:db8:eeee::1/64"])
            },
        ];
        let on_link = on_link_v6(&ifaces);
        assert_eq!(
            on_link,
            ["2a01:5a8:80f:3772::/64".parse::<Ipv6Net>().unwrap()]
        );

        let table = [
            // `is_lan_addr` still decides first.
            ("192.168.1.5", true),
            ("fe80::2", true),
            ("fd00::1", true),
            // A neighbour's SLAAC address on the same link, and this machine's own.
            ("2a01:5a8:80f:3772:4d96:9e84:c9ae:14b8", true),
            ("2a01:5a8:80f:3772::f901", true),
            // The next /64 over is off the link.
            ("2a01:5a8:80f:3773::1", false),
            // Behind a VPN, a tunnel or a down interface.
            ("2001:db8:aaaa::9", false),
            ("2001:db8:bbbb::9", false),
            ("2001:db8:cccc::9", false),
            ("2001:db8:eeee::9", false),
            ("2001:4860:4860::8888", false),
            // CGNAT and public IPv4 stay refused.
            ("100.64.0.1", false),
            ("8.8.8.8", false),
        ];
        for (addr, lan) in table {
            assert_eq!(
                is_lan_path_ip_with(ip(addr), || on_link.clone()),
                lan,
                "{addr}"
            );
        }
        assert!(!is_lan_path_ip_with(ip("2a01:5a8:80f:3772::1"), Vec::new));
        // A LAN address never reads the interfaces.
        assert!(is_lan_path_ip_with(ip("10.0.0.2"), || unreachable!()));
    }

    fn node() -> EndpointId {
        SecretKey::generate().public()
    }

    fn relay() -> RelayUrl {
        "https://relay.example.test".parse().unwrap()
    }

    #[test]
    fn describe_path_names_direct_and_relay_paths_with_rtt() {
        let direct = TransportAddr::Ip("203.0.113.5:4242".parse().unwrap());
        assert_eq!(
            describe_path(&direct, Some(Duration::from_millis(23))),
            "direct 203.0.113.5:4242 rtt 23 ms"
        );
        assert_eq!(
            describe_path(&TransportAddr::Relay(relay()), None),
            format!("relay {} rtt ?", relay())
        );
    }

    #[test]
    fn link_of_maps_the_selected_path() {
        assert_eq!(
            link_of(Some((true, Duration::from_millis(8)))),
            PeerLink::Direct { rtt_ms: 8 }
        );
        assert_eq!(
            link_of(Some((false, Duration::from_millis(130)))),
            PeerLink::Relay { rtt_ms: 130 }
        );
        assert_eq!(link_of(None), PeerLink::Unknown);
        assert_eq!(
            link_of(Some((true, Duration::MAX))),
            PeerLink::Direct { rtt_ms: u32::MAX },
            "an RTT past u32 saturates"
        );
    }

    #[test]
    fn peer_link_displays_and_ranks() {
        for (link, text, class, rtt_ms) in [
            (PeerLink::Direct { rtt_ms: 8 }, "direct 8 ms", 0, 8),
            (PeerLink::Relay { rtt_ms: 130 }, "relay 130 ms", 1, 130),
            (PeerLink::Unknown, "unknown", 2, 0),
        ] {
            assert_eq!(link.to_string(), text);
            assert_eq!(link.class(), class, "{link}");
            assert_eq!(link.rtt_ms(), rtt_ms, "{link}");
        }
    }

    #[test]
    fn addr_diff_lists_added_and_removed_entries() {
        let sock = |s: &str| s.parse::<SocketAddr>().unwrap();
        let a = EndpointAddr::new(node())
            .with_ip_addr(sock("192.168.68.80:5000"))
            .with_ip_addr(sock("10.0.0.5:5000"));
        let b = EndpointAddr::new(node())
            .with_ip_addr(sock("192.168.68.80:5000"))
            .with_ip_addr(sock("198.51.100.7:50123"));
        let (added, removed) = addr_diff(&a, &b);
        assert_eq!(added, vec![TransportAddr::Ip(sock("198.51.100.7:50123"))]);
        assert_eq!(removed, vec![TransportAddr::Ip(sock("10.0.0.5:5000"))]);
    }

    #[test]
    fn who_names_the_protocol_the_direction_and_the_short_id() {
        let id = node();
        let short = id.fmt_short().to_string();
        assert_eq!(short.len(), 10);
        assert_eq!(who(ALPN_HTTP, id, true), format!("http to {short}"));
        assert_eq!(who(ALPN_RPC, id, false), format!("rpc from {short}"));
    }

    #[test]
    fn addr_change_line_marks_each_entry_and_skips_no_change() {
        let sock = |s: &str| s.parse::<SocketAddr>().unwrap();
        let id = node();
        let a = EndpointAddr::new(id).with_ip_addr(sock("10.0.0.5:50123"));
        let b = EndpointAddr::new(id).with_ip_addr(sock("198.51.100.7:50123"));
        assert_eq!(
            addr_change_line(&a, &b).as_deref(),
            Some("+Ip 198.51.100.7:50123 -Ip 10.0.0.5:50123")
        );
        let c = a.clone().with_relay_url(relay());
        assert_eq!(
            addr_change_line(&a, &c),
            Some(format!("+Relay {}", relay()))
        );
        assert_eq!(addr_change_line(&a, &a), None);
    }

    #[test]
    fn net_report_line_names_what_the_owner_step_reads() {
        let mut report = NetReport::default();
        assert_eq!(
            net_report_line(&report),
            "udp_v4 false, global_v4 None, mapping varies by dest None, relay None"
        );
        report.udp_v4 = true;
        report.global_v4 = Some("198.51.100.7:50123".parse().unwrap());
        report.mapping_varies_by_dest_ipv4 = Some(false);
        report.preferred_relay = Some(relay());
        // No latency for that relay: the URL alone.
        assert_eq!(
            net_report_line(&report),
            format!(
                "udp_v4 true, global_v4 Some(198.51.100.7:50123), mapping varies by dest Some(false), relay Some({})",
                relay()
            )
        );
        // With latencies: that relay's fastest probe, never another relay's.
        let ms = |ms: u32| serde_json::json!({ "secs": 0, "nanos": ms * 1_000_000 });
        report.relay_latency = serde_json::from_value(serde_json::json!({
            "ipv4": { relay().to_string(): ms(61), "https://other.example.test/": ms(5) },
            "ipv6": {},
            "https": { relay().to_string(): ms(90) },
        }))
        .unwrap();
        assert!(
            net_report_line(&report).ends_with(&format!("relay Some({}) 61 ms", relay())),
            "{}",
            net_report_line(&report)
        );
    }

    #[tokio::test]
    async fn lan_guard_rejects_relay_and_public_addrs() {
        let id = node();
        let via_relay = EndpointAddr::new(id).with_relay_url(relay());
        let public = EndpointAddr::new(id).with_ip_addr("8.8.8.8:1234".parse().unwrap());
        let private = EndpointAddr::new(id).with_ip_addr("192.168.1.5:1234".parse().unwrap());

        // An internet-bound endpoint and a remote that isn't lan-only: RPC (a split internet loom's
        // tunnels) and HTTP go wherever the endpoint can reach it.
        let guard = LanGuard {
            allow: SharedAllowlist::default(),
            internet: true,
        };
        for alpn in [ALPN_RPC, ALPN_HTTP] {
            assert!(matches!(
                guard.before_connect(&via_relay, alpn).await,
                BeforeConnectOutcome::Accept
            ));
        }

        // A remote in lan looms only stays on LAN IPs.
        let lan_only = LanGuard {
            allow: Arc::new(RwLock::new(Allowlist::from_looms(
                &[runtime_loom(
                    "LM-LAN",
                    NetworkMode::Lan,
                    Layout::Split,
                    &[("m-x", id)],
                    None,
                )],
                "m-me",
            ))),
            internet: true,
        };
        // An endpoint with no internet loom has no relay: every dial stays on LAN IPs.
        let lan_bound = LanGuard {
            allow: SharedAllowlist::default(),
            internet: false,
        };
        for guard in [&lan_only, &lan_bound] {
            for alpn in [ALPN_RPC, ALPN_HTTP] {
                assert!(matches!(
                    guard.before_connect(&via_relay, alpn).await,
                    BeforeConnectOutcome::Reject
                ));
                assert!(matches!(
                    guard.before_connect(&public, alpn).await,
                    BeforeConnectOutcome::Reject
                ));
                assert!(matches!(
                    guard.before_connect(&private, alpn).await,
                    BeforeConnectOutcome::Accept
                ));
                // A dial by id alone (mDNS) has no address to check yet.
                assert!(matches!(
                    guard.before_connect(&EndpointAddr::new(id), alpn).await,
                    BeforeConnectOutcome::Accept
                ));
            }
        }
    }

    #[test]
    fn dial_needs_path_guard_only_for_lan_dials_on_an_internet_bound_endpoint() {
        // The hooks skip a remote that is also in an internet loom, so the dial guards it.
        assert!(dial_needs_path_guard(Mode::Lan, true));
        // A lan-only endpoint's hook already guarded every connection.
        assert!(!dial_needs_path_guard(Mode::Lan, false));
        assert!(!dial_needs_path_guard(Mode::Internet, true));
        assert!(!dial_needs_path_guard(Mode::Internet, false));
    }

    #[test]
    fn lan_incoming_filter_rejects_public_and_relay() {
        let via_relay = IncomingAddr::Relay {
            url: relay(),
            endpoint_id: node(),
        };
        let public = IncomingAddr::Ip("8.8.8.8:1234".parse().unwrap());
        let private = IncomingAddr::Ip("192.168.1.5:1234".parse().unwrap());
        assert_eq!(
            incoming_outcome(&via_relay, false),
            IncomingFilterOutcome::Reject
        );
        assert_eq!(
            incoming_outcome(&public, false),
            IncomingFilterOutcome::Reject
        );
        assert_eq!(
            incoming_outcome(&private, false),
            IncomingFilterOutcome::Accept
        );
        for addr in [via_relay, public, private] {
            assert_eq!(incoming_outcome(&addr, true), IncomingFilterOutcome::Accept);
        }
    }

    #[test]
    fn iroh_relay_url_from_prefers_runtime_then_compiled_then_base() {
        let base = || "https://relay.loomshare.app".to_owned();
        let url = |s: &str| s.parse::<RelayUrl>().unwrap();
        assert_eq!(
            iroh_relay_url_from(
                Some("http://runtime.test:3340".into()),
                Some("https://compiled.test"),
                base()
            ),
            url("http://runtime.test:3340")
        );
        assert_eq!(
            iroh_relay_url_from(None, Some("https://compiled.test"), base()),
            url("https://compiled.test")
        );
        assert_eq!(
            iroh_relay_url_from(Some(String::new()), Some("https://compiled.test"), base()),
            url("https://compiled.test")
        );
        assert_eq!(
            iroh_relay_url_from(Some(String::new()), Some(""), base()),
            url("https://relay.loomshare.app")
        );
        assert_eq!(
            iroh_relay_url_from(None, None, base()),
            url("https://relay.loomshare.app")
        );
    }

    #[test]
    fn internet_addr_json_fits_presence_limit() {
        let mut addr = EndpointAddr::new(node())
            .with_relay_url(relay())
            .with_ip_addr("192.168.1.5:41000".parse().unwrap())
            .with_ip_addr("203.0.113.7:41000".parse().unwrap());
        for i in 0..40u16 {
            let v6 =
                std::net::Ipv6Addr::new(0x2001, 0xdb8, 0x1234, 0x5678, i, 0xabcd, 0xef01, 0x2345);
            addr = addr.with_ip_addr(SocketAddr::new(v6.into(), 41000));
        }
        assert!(serde_json::to_string(&addr).unwrap().len() > NODE_ADDR_MAX);

        let json = addr_json(addr.clone());
        assert!(json.len() <= NODE_ADDR_MAX, "{} characters", json.len());
        let back: EndpointAddr = serde_json::from_str(&json).unwrap();
        assert_eq!(back.id, addr.id);
        assert!(back.addrs.contains(&TransportAddr::Relay(relay())));
        // IPv6 entries go first, so both IPv4 ones stay.
        assert_eq!(back.ip_addrs().filter(|a| a.is_ipv4()).count(), 2);

        // A short address is left alone.
        let short = EndpointAddr::new(node()).with_relay_url(relay());
        assert_eq!(
            addr_json(short.clone()),
            serde_json::to_string(&short).unwrap()
        );
    }

    fn runtime_loom(
        loom_id: &str,
        network: NetworkMode,
        layout: Layout,
        peers: &[(&str, EndpointId)],
        head: Option<&str>,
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
            peers: peers
                .iter()
                .map(|(machine_id, id)| Peer {
                    uid: format!("uid-{machine_id}"),
                    machine_id: (*machine_id).into(),
                    node_id: id.to_string(),
                    node_addr: None,
                    given_memory_gb: Some(8.0),
                    online: true,
                    ready: true,
                })
                .collect(),
            head: head.map(|machine_id| HeadRef {
                machine_id: machine_id.into(),
            }),
        }
    }

    #[test]
    fn allowlist_admits_peers_only_in_their_loom_mode() {
        let (lan_peer, net_peer, head, stranger) = (node(), node(), node(), node());
        let allow = Allowlist::from_looms(
            &[
                runtime_loom(
                    "LM-LAN",
                    NetworkMode::Lan,
                    Layout::Split,
                    &[("m-lan", lan_peer), ("m-head", head)],
                    Some("m-head"),
                ),
                runtime_loom(
                    "LM-NET",
                    NetworkMode::Internet,
                    Layout::Copies,
                    &[("m-net", net_peer)],
                    None,
                ),
            ],
            "m-me",
        );
        assert!(allow.admits_node(Mode::Lan, &lan_peer));
        assert!(!allow.admits_node(Mode::Internet, &lan_peer));
        assert!(allow.admits_node(Mode::Internet, &net_peer));
        assert!(!allow.admits_node(Mode::Lan, &net_peer));
        assert!(!allow.admits_node(Mode::Lan, &stranger));

        assert_eq!(
            allow.admits_stream(Mode::Lan, &lan_peer, ALPN_HTTP, "LM-LAN"),
            Ok(())
        );
        assert_eq!(
            allow.admits_stream(Mode::Lan, &head, ALPN_RPC, "LM-LAN"),
            Ok(())
        );
        assert!(
            allow
                .admits_stream(Mode::Lan, &lan_peer, ALPN_RPC, "LM-LAN")
                .is_err()
        );
        assert_eq!(
            allow.admits_stream(Mode::Lan, &lan_peer, ALPN_HTTP, "LM-NET"),
            Err("not a member of this loom")
        );
        assert_eq!(
            allow.admits_stream(Mode::Internet, &lan_peer, ALPN_HTTP, "LM-LAN"),
            Err("wrong connection mode")
        );
        assert!(
            allow
                .admits_stream(Mode::Internet, &net_peer, ALPN_RPC, "LM-NET")
                .is_err()
        );

        // This machine as the head takes RPC from nobody.
        let as_head = Allowlist::from_looms(
            &[runtime_loom(
                "LM-LAN",
                NetworkMode::Lan,
                Layout::Split,
                &[("m-lan", lan_peer)],
                Some("m-me"),
            )],
            "m-me",
        );
        assert!(
            as_head
                .admits_stream(Mode::Lan, &lan_peer, ALPN_RPC, "LM-LAN")
                .is_err()
        );
    }

    #[test]
    fn allowlist_admits_rpc_for_split_internet_loom_from_head_only() {
        let (a, head) = (node(), node());
        let split = runtime_loom(
            "LM-SPLIT",
            NetworkMode::Internet,
            Layout::Split,
            &[("m-a", a), ("m-h", head)],
            Some("m-h"),
        );
        let copies = runtime_loom(
            "LM-COPY",
            NetworkMode::Internet,
            Layout::Copies,
            &[("m-h", head)],
            Some("m-h"),
        );
        let allow = Allowlist::from_looms(&[split, copies], "m-me");
        assert_eq!(
            allow.admits_stream(Mode::Internet, &head, ALPN_RPC, "LM-SPLIT"),
            Ok(())
        );
        assert_eq!(
            allow.admits_stream(Mode::Internet, &a, ALPN_RPC, "LM-SPLIT"),
            Err(NOT_THE_HEAD)
        );
        assert_eq!(
            allow.admits_stream(Mode::Internet, &head, ALPN_RPC, "LM-COPY"),
            Err(RPC_SPLIT_ONLY)
        );
        assert_eq!(
            allow.admits_stream(Mode::Lan, &head, ALPN_RPC, "LM-SPLIT"),
            Err(WRONG_MODE)
        );
    }

    #[test]
    fn peer_addr_from_peer_reads_presence_node_addr() {
        let id = node();
        let mut peer = runtime_loom(
            "LM-NET",
            NetworkMode::Internet,
            Layout::Copies,
            &[("m-1", id)],
            None,
        )
        .peers
        .remove(0);
        assert_eq!(PeerAddr::from_peer(&peer).unwrap().addr, None);

        let published = EndpointAddr::new(id).with_relay_url(relay());
        peer.node_addr = Some(serde_json::to_string(&published).unwrap());
        let parsed = PeerAddr::from_peer(&peer).unwrap();
        assert_eq!(parsed.node_id, id);
        assert_eq!(parsed.addr, Some(published));

        // An address published for another node is never dialled for this one.
        peer.node_addr = Some(serde_json::to_string(&EndpointAddr::new(node())).unwrap());
        assert!(PeerAddr::from_peer(&peer).is_err());
        peer.node_id = "not a node id".into();
        assert!(PeerAddr::from_peer(&peer).is_err());
    }

    #[test]
    fn hold_delay_doubles_from_2s_and_caps_at_60s() {
        let secs: Vec<u64> = (0..8).map(|n| hold_delay(n).as_secs()).collect();
        assert_eq!(secs, [0, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(hold_delay(u32::MAX).as_secs(), 60, "a head away for days");
    }

    #[test]
    fn next_failures_resets_only_after_a_stable_hold() {
        for (failures, lived, want) in [
            (0, Duration::from_secs(1), 1),
            (3, Duration::from_secs(59), 4),
            (3, Duration::from_secs(60), 0),
            (3, Duration::from_secs(3600), 0),
            (u32::MAX, Duration::from_secs(1), u32::MAX),
        ] {
            assert_eq!(
                next_failures(failures, lived),
                want,
                "{failures} failures, lived {lived:?}"
            );
        }
    }
}
