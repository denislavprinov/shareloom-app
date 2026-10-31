//! The loom beacon: an mDNS service (`_shareloom._udp.local.`) per loom this machine announces, so
//! machines on the same network find each other's looms. Public looms carry their ID, name and model;
//! private looms carry only the loom key, `hex(sha256(loomId))[..16]`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Runtime, State};

use crate::error::CommandError;
use crate::lan::netid::current_network;
use crate::machine::identity;

pub const SERVICE_TYPE: &str = "_shareloom._udp.local.";
/// SRV records need a port; nothing listens on it.
pub const BEACON_PORT: u16 = 41414;

const TXT_VERSION: &str = "1";
const NAME_MAX_CHARS: usize = 40;
/// Characters of the machine ID in instance and host names.
const MACHINE_PREFIX_CHARS: usize = 12;
const SCAN_MIN_MS: u64 = 500;
const SCAN_MAX_MS: u64 = 10_000;

/// A loom this machine announces (what the webview sends to `lan_announce`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnouncedLoom {
    pub loom_id: String,
    pub public: bool,
    pub name: String,
    pub model_id: String,
}

/// A beacon seen by `lan_scan`. `loom_id`, `name` and `model_id` are `None` for a private loom.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanBeacon {
    pub loom_key: String,
    pub loom_id: Option<String>,
    pub name: Option<String>,
    pub model_id: Option<String>,
    pub machine_id: String,
    pub network_id: String,
}

/// Lowercase `hex(sha256(loomId))[..16]`.
pub fn loom_key(loom_id: &str) -> String {
    hex::encode(&Sha256::digest(loom_id.as_bytes())[..8])
}

/// The TXT record: `v`, `key`, `mid` and `net` always; `id`, `name` (at most 40 characters) and `model`
/// for public looms only.
pub fn encode_txt(
    loom: &AnnouncedLoom,
    machine_id: &str,
    network_id: &str,
) -> Vec<(String, String)> {
    let mut txt = vec![
        ("v".to_owned(), TXT_VERSION.to_owned()),
        ("key".to_owned(), loom_key(&loom.loom_id)),
        ("mid".to_owned(), machine_id.to_owned()),
        ("net".to_owned(), network_id.to_owned()),
    ];
    if loom.public {
        txt.push(("id".to_owned(), loom.loom_id.clone()));
        txt.push((
            "name".to_owned(),
            loom.name.chars().take(NAME_MAX_CHARS).collect(),
        ));
        txt.push(("model".to_owned(), loom.model_id.clone()));
    }
    txt
}

/// A beacon from a TXT record; `None` for another version, a missing required key, a malformed key, or
/// an `id` that isn't a loom ID or doesn't hash to `key`.
pub fn decode_txt(props: &HashMap<String, String>) -> Option<LanBeacon> {
    if props.get("v")? != TXT_VERSION {
        return None;
    }
    let key = props.get("key")?;
    if !is_loom_key(key) {
        return None;
    }
    let machine_id = props.get("mid")?;
    let network_id = props.get("net")?;
    let loom_id = match props.get("id") {
        Some(id) if is_loom_id(id) && loom_key(id) == *key => Some(id.clone()),
        Some(_) => return None,
        None => None,
    };
    let public = loom_id.is_some();
    Some(LanBeacon {
        loom_key: key.clone(),
        loom_id,
        name: props.get("name").filter(|_| public).cloned(),
        model_id: props.get("model").filter(|_| public).cloned(),
        machine_id: machine_id.clone(),
        network_id: network_id.clone(),
    })
}

/// `(to unregister, to register)` going from the `prev` instance names to `next`.
pub fn announce_diff(
    prev: &BTreeSet<String>,
    next: &BTreeSet<String>,
) -> (Vec<String>, Vec<String>) {
    (
        prev.difference(next).cloned().collect(),
        next.difference(prev).cloned().collect(),
    )
}

/// The first 12 characters of the machine ID, `-`, the loom key.
pub fn instance_name(machine_id: &str, loom_key: &str) -> String {
    format!("{}-{loom_key}", machine_prefix(machine_id))
}

fn machine_prefix(machine_id: &str) -> String {
    machine_id.chars().take(MACHINE_PREFIX_CHARS).collect()
}

/// 16 lowercase hex characters.
fn is_loom_key(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `LM-XXXX-XXXX` in Crockford base32 (no `I`, `L`, `O` or `U`).
fn is_loom_id(s: &str) -> bool {
    let crockford = |b: u8| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b));
    let b = s.as_bytes();
    b.len() == 12
        && s.starts_with("LM-")
        && b[7] == b'-'
        && b[3..7].iter().chain(&b[8..]).all(|&c| crockford(c))
}

/// The scan timeout, clamped to 500 ms..=10 s.
fn scan_timeout(timeout_ms: u64) -> Duration {
    Duration::from_millis(timeout_ms.clamp(SCAN_MIN_MS, SCAN_MAX_MS))
}

struct Registered {
    fullname: String,
    txt: Vec<(String, String)>,
}

/// The mDNS daemon (created on first use) and the instances this machine has registered.
#[derive(Default)]
pub struct LanState {
    daemon: Mutex<Option<ServiceDaemon>>,
    registered: Mutex<BTreeMap<String, Registered>>,
    /// Held for a whole scan: a second `browse` replaces the first one's querier, and `stop_browse`
    /// removes it.
    scan_lock: tokio::sync::Mutex<()>,
    /// Held for a whole `lan_announce` (FIFO): calls apply in the order they were made, even when an
    /// earlier call's network lookup is slower.
    announce_lock: tokio::sync::Mutex<()>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl LanState {
    fn daemon(&self) -> Result<ServiceDaemon, String> {
        let mut daemon = lock(&self.daemon);
        if let Some(daemon) = daemon.as_ref() {
            return Ok(daemon.clone());
        }
        let created = ServiceDaemon::new().map_err(|e| e.to_string())?;
        *daemon = Some(created.clone());
        Ok(created)
    }

    /// Registers exactly `looms` (idempotent). Without a network it unregisters everything. An instance
    /// whose TXT changed (another network, a renamed loom, a visibility switch) is registered again.
    pub fn announce(
        &self,
        machine_id: &str,
        network_id: Option<&str>,
        looms: &[AnnouncedLoom],
    ) -> Result<(), String> {
        let next: BTreeMap<String, Vec<(String, String)>> = match network_id {
            Some(network_id) => looms
                .iter()
                .map(|loom| {
                    (
                        instance_name(machine_id, &loom_key(&loom.loom_id)),
                        encode_txt(loom, machine_id, network_id),
                    )
                })
                .collect(),
            None => BTreeMap::new(),
        };
        let mut registered = lock(&self.registered);
        let changed: Vec<String> = registered
            .iter()
            .filter(|(instance, r)| next.get(*instance).is_some_and(|txt| *txt != r.txt))
            .map(|(instance, _)| instance.clone())
            .collect();
        let prev: BTreeSet<String> = registered.keys().cloned().collect();
        let (mut gone, mut added) = announce_diff(&prev, &next.keys().cloned().collect());
        gone.extend(changed.iter().cloned());
        added.extend(changed);
        if gone.is_empty() && added.is_empty() {
            return Ok(());
        }
        let daemon = self.daemon()?;
        for instance in gone {
            if let Some(r) = registered.remove(&instance)
                && let Err(e) = daemon.unregister(&r.fullname)
            {
                log::warn!("lan beacon: unregister {}: {e}", r.fullname);
            }
        }
        let host = format!("sl-{}.local.", machine_prefix(machine_id));
        for instance in added {
            let txt = next[&instance].clone();
            let info = ServiceInfo::new(SERVICE_TYPE, &instance, &host, (), BEACON_PORT, &txt[..])
                .map_err(|e| e.to_string())?
                .enable_addr_auto();
            let fullname = info.get_fullname().to_string();
            daemon.register(info).map_err(|e| e.to_string())?;
            registered.insert(instance, Registered { fullname, txt });
        }
        Ok(())
    }

    /// Every beacon resolved before `timeout`, this machine's own included, one per
    /// `(machine_id, loom_key)`.
    pub async fn scan(&self, timeout: Duration) -> Result<Vec<LanBeacon>, String> {
        let _scan = self.scan_lock.lock().await;
        let daemon = self.daemon()?;
        let events = daemon.browse(SERVICE_TYPE).map_err(|e| e.to_string())?;
        let deadline = tokio::time::Instant::now() + timeout;
        let mut found = BTreeMap::new();
        // Ends at the deadline, or when the daemon shuts down and closes the channel.
        while let Ok(Ok(event)) = tokio::time::timeout_at(deadline, events.recv_async()).await {
            if let ServiceEvent::ServiceResolved(service) = event {
                let props: HashMap<String, String> = service
                    .get_properties()
                    .iter()
                    .map(|p| (p.key().to_string(), p.val_str().to_string()))
                    .collect();
                if let Some(beacon) = decode_txt(&props) {
                    found.insert((beacon.machine_id.clone(), beacon.loom_key.clone()), beacon);
                }
            }
        }
        if let Err(e) = daemon.stop_browse(SERVICE_TYPE) {
            log::warn!("lan beacon: stop browse: {e}");
        }
        Ok(found.into_values().collect())
    }

    /// Stops the daemon, which sends goodbye packets for every registered instance.
    pub fn shutdown(&self) {
        let daemon = lock(&self.daemon).take();
        lock(&self.registered).clear();
        if let Some(daemon) = daemon
            && let Ok(status) = daemon.shutdown()
        {
            let _ = status.recv_timeout(Duration::from_millis(500));
        }
    }
}

/// Announces exactly `looms` on the current network (idempotent); off any network it unregisters them.
#[tauri::command]
pub async fn lan_announce<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, LanState>,
    looms: Vec<AnnouncedLoom>,
) -> Result<(), CommandError> {
    let _announce = state.announce_lock.lock().await;
    let id = identity::load_or_create(&app)?;
    let (network_id, _) = tauri::async_runtime::spawn_blocking(current_network)
        .await
        .map_err(|e| e.to_string())?;
    state.announce(&id.machine_id, network_id.as_deref(), &looms)?;
    Ok(())
}

/// The beacons seen within `timeout_ms` (clamped to 500..=10000).
#[tauri::command]
pub async fn lan_scan(
    state: State<'_, LanState>,
    timeout_ms: u64,
) -> Result<Vec<LanBeacon>, CommandError> {
    Ok(state.scan(scan_timeout(timeout_ms)).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MACHINE: &str = "0123456789abcdef-machine";
    const NET: &str = "979e4832fce3fbf7";

    fn loom(loom_id: &str, public: bool, name: &str) -> AnnouncedLoom {
        AnnouncedLoom {
            loom_id: loom_id.into(),
            public,
            name: name.into(),
            model_id: "placeholder-small".into(),
        }
    }

    fn props(txt: Vec<(String, String)>) -> HashMap<String, String> {
        txt.into_iter().collect()
    }

    fn set(names: &[&str]) -> BTreeSet<String> {
        names.iter().map(|n| (*n).to_owned()).collect()
    }

    #[test]
    fn loom_key_vectors() {
        assert_eq!(loom_key("LM-7K3Q-92XD"), "008e684d57595f42");
        assert_eq!(loom_key("LM-T4GN-8RVA"), "06f76d97dfb06878");
    }

    #[test]
    fn public_round_trip() {
        let txt = encode_txt(&loom("LM-7K3Q-92XD", true, "Study group"), MACHINE, NET);
        assert_eq!(
            decode_txt(&props(txt)),
            Some(LanBeacon {
                loom_key: "008e684d57595f42".into(),
                loom_id: Some("LM-7K3Q-92XD".into()),
                name: Some("Study group".into()),
                model_id: Some("placeholder-small".into()),
                machine_id: MACHINE.into(),
                network_id: NET.into(),
            })
        );
    }

    #[test]
    fn private_hides_identity() {
        let txt = props(encode_txt(
            &loom("LM-7K3Q-92XD", false, "Study group"),
            MACHINE,
            NET,
        ));
        for key in ["id", "name", "model"] {
            assert!(!txt.contains_key(key), "private TXT carries {key}");
        }
        let beacon = decode_txt(&txt).expect("a private beacon decodes");
        assert_eq!(beacon.loom_id, None);
        assert_eq!(beacon.name, None);
        assert_eq!(beacon.model_id, None);
        assert_eq!(beacon.loom_key, loom_key("LM-7K3Q-92XD"));
    }

    #[test]
    fn rejects_mismatched_id_and_key() {
        let mut txt = props(encode_txt(&loom("LM-7K3Q-92XD", true, "A"), MACHINE, NET));
        txt.insert("key".into(), loom_key("LM-T4GN-8RVA"));
        assert_eq!(decode_txt(&txt), None);
    }

    #[test]
    fn rejects_bad_version_or_missing() {
        let good = props(encode_txt(&loom("LM-7K3Q-92XD", true, "A"), MACHINE, NET));
        assert!(decode_txt(&good).is_some());

        let mut v2 = good.clone();
        v2.insert("v".into(), "2".into());
        assert_eq!(decode_txt(&v2), None);

        let mut no_mid = good.clone();
        no_mid.remove("mid");
        assert_eq!(decode_txt(&no_mid), None);

        let mut bad_key = good;
        bad_key.remove("id");
        bad_key.insert("key".into(), "XYZ".into());
        assert_eq!(decode_txt(&bad_key), None);
    }

    #[test]
    fn long_names_truncate() {
        let name = "n".repeat(60);
        let txt = encode_txt(&loom("LM-7K3Q-92XD", true, &name), MACHINE, NET);
        let beacon = decode_txt(&props(txt)).expect("a public beacon decodes");
        assert_eq!(beacon.name.map(|n| n.chars().count()), Some(40));
    }

    #[test]
    fn diff_registers_and_unregisters() {
        assert_eq!(
            announce_diff(&set(&["a", "b"]), &set(&["b", "c"])),
            (vec!["a".to_owned()], vec!["c".to_owned()])
        );
    }

    #[test]
    fn instance_name_shape() {
        assert_eq!(
            instance_name("0123456789abcdef", "008e684d57595f42"),
            "0123456789ab-008e684d57595f42"
        );
    }

    /// Manual: multicast loopback is unreliable on CI.
    /// `cargo test --manifest-path src-tauri/Cargo.toml beacon -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn announce_then_scan_same_host() {
        let state = LanState::default();
        let machine_id = "beacon-test-machine-0001";
        let announced = loom("LM-7K3Q-92XD", true, "Beacon test");
        state
            .announce(machine_id, Some(NET), std::slice::from_ref(&announced))
            .expect("announce");
        let found = state.scan(Duration::from_millis(3000)).await.expect("scan");
        state.shutdown();
        assert!(
            found.iter().any(|b| b.machine_id == machine_id
                && b.loom_id.as_deref() == Some(announced.loom_id.as_str())),
            "own beacon not found in {found:?}"
        );
    }
}
