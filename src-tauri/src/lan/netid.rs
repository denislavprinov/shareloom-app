//! Which local network this machine is on: an ID from the default gateway's MAC and the subnet, and the
//! network's name where the OS gives it without extra permissions.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use netdev::ipnet::{Ipv4Net, Ipv6Net};
use netdev::{MacAddr, NetworkDevice};
use sha2::{Digest, Sha256};

/// How long the network-name lookup may take before it gives up.
#[cfg(any(windows, target_os = "linux"))]
const NAME_TIMEOUT: Duration = Duration::from_secs(2);

/// `hex(sha256("{mac}|{subnet}"))[..16]`, with the MAC in lowercase colon form (`AA-BB-…` → `aa:bb:…`).
pub fn network_id(gateway_mac: &str, subnet: &str) -> String {
    let mac = gateway_mac.to_lowercase().replace('-', ":");
    hex::encode(&Sha256::digest(format!("{mac}|{subnet}"))[..8])
}

/// `(networkId, networkName)` for the default route's network; `(None, None)` without one.
pub fn current_network() -> (Option<String>, Option<String>) {
    let Ok(iface) = netdev::get_default_interface() else {
        return (None, None);
    };
    let id = iface.gateway.as_ref().and_then(|gateway| {
        let subnet = subnet(&iface.ipv4, &iface.ipv6, gateway)?;
        Some(network_id(&gateway_key(gateway)?, &subnet))
    });
    match id {
        Some(id) => (Some(id), network_name()),
        None => (None, None),
    }
}

/// The interface's IPv4 net that holds the gateway, else its IPv6 net that holds the gateway, else its
/// first IPv6 net, truncated to the prefix (`192.168.1.0/24`). Link-local IPv6 nets are skipped: every
/// network has `fe80::/64`.
fn subnet(ipv4: &[Ipv4Net], ipv6: &[Ipv6Net], gateway: &NetworkDevice) -> Option<String> {
    if let Some(gw) = gateway.ipv4.first()
        && let Some(net) = ipv4.iter().find(|net| net.contains(gw))
    {
        return Some(net.trunc().to_string());
    }
    let routable: Vec<&Ipv6Net> = ipv6
        .iter()
        .filter(|net| !net.addr().is_unicast_link_local())
        .collect();
    routable
        .iter()
        .find(|net| gateway.ipv6.iter().any(|gw| net.contains(gw)))
        .or(routable.first())
        .map(|net| net.trunc().to_string())
}

/// The gateway's MAC, or its IP address when the OS can't resolve the MAC (the zero address).
fn gateway_key(gateway: &NetworkDevice) -> Option<String> {
    if gateway.mac_addr != MacAddr::zero() {
        return Some(gateway.mac_addr.to_string());
    }
    gateway
        .ipv4
        .first()
        .map(ToString::to_string)
        .or_else(|| gateway.ipv6.first().map(ToString::to_string))
}

/// Windows 11 24H2 and later refuse without location permission; that output has no SSID line.
#[cfg(windows)]
fn network_name() -> Option<String> {
    let out = run_with_timeout(
        Command::new("netsh").args(["wlan", "show", "interfaces"]),
        NAME_TIMEOUT,
    )?;
    parse_netsh_ssid(&out)
}

/// `--rescan no` answers from nmcli's cache instead of rescanning past the deadline.
#[cfg(target_os = "linux")]
fn network_name() -> Option<String> {
    let out = run_with_timeout(
        Command::new("nmcli").args([
            "-t",
            "-f",
            "ACTIVE,SSID",
            "dev",
            "wifi",
            "list",
            "--rescan",
            "no",
        ]),
        NAME_TIMEOUT,
    )?;
    parse_nmcli_ssid(&out)
}

/// macOS needs Location Services for the SSID.
#[cfg(not(any(windows, target_os = "linux")))]
fn network_name() -> Option<String> {
    None
}

/// The `SSID` value of `netsh wlan show interfaces` (not `BSSID`).
pub fn parse_netsh_ssid(out: &str) -> Option<String> {
    out.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        let value = value.trim();
        (key.trim() == "SSID" && !value.is_empty()).then(|| value.to_owned())
    })
}

/// The SSID on the `yes:` line of `nmcli -t -f ACTIVE,SSID dev wifi`, which escapes `:` and `\` as
/// `\:` and `\\`.
pub fn parse_nmcli_ssid(out: &str) -> Option<String> {
    out.lines().find_map(|line| {
        let mut ssid = String::new();
        let mut chars = line.strip_prefix("yes:")?.chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => ssid.extend(chars.next()),
                c => ssid.push(c),
            }
        }
        (!ssid.is_empty()).then_some(ssid)
    })
}

/// Runs `cmd` and returns its stdout when it exits with status 0 within `timeout`; kills it and returns
/// `None` at the deadline, and `None` on any error. Sync, so callers need no async runtime.
pub fn run_with_timeout(cmd: &mut Command, timeout: Duration) -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: release builds use the windows subsystem, so a console would flash.
        cmd.creation_flags(0x0800_0000);
    }
    let deadline = Instant::now() + timeout;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // Read on a helper thread, so a child that fills the pipe buffer can't stall the wait below.
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = tx.send(stdout.read_to_end(&mut out).map(|_| out));
    });
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    let out = rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()?
        .ok()?;
    Some(String::from_utf8_lossy(&out).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_id_vector() {
        assert_eq!(
            network_id("aa:bb:cc:dd:ee:ff", "192.168.1.0/24"),
            "979e4832fce3fbf7"
        );
    }

    #[test]
    fn mac_is_normalised() {
        assert_eq!(
            network_id("AA-BB-CC-DD-EE-FF", "192.168.1.0/24"),
            "979e4832fce3fbf7"
        );
    }

    #[test]
    fn subnet_changes_id() {
        assert_ne!(
            network_id("aa:bb:cc:dd:ee:ff", "192.168.2.0/24"),
            "979e4832fce3fbf7"
        );
    }

    #[test]
    fn netsh_reads_ssid_not_bssid() {
        let out = "\r\nThere is 1 interface on the system:\r\n\r\n    Name                   : Wi-Fi\r\n    State                  : connected\r\n    SSID                   : Home-5G\r\n    BSSID                  : aa:bb:cc:dd:ee:ff\r\n";
        assert_eq!(parse_netsh_ssid(out), Some("Home-5G".into()));
    }

    #[test]
    fn netsh_location_error_is_none() {
        let out = "Network shell commands need location permission to access WLAN information. Turn on Location services on the Location page in Privacy & security settings.\r\n\r\nHere is the URI for the Location page in the Settings app:\r\nms-settings:privacy-location\r\nTo open the Location page in the Settings app, hold down the Ctrl key and select the link, or run the following command:\r\nstart ms-settings:privacy-location\r\nFunction WlanQueryInterface returned error 5:\r\nAccess is denied.\r\n";
        assert_eq!(parse_netsh_ssid(out), None);
    }

    #[test]
    fn nmcli_active_line() {
        assert_eq!(
            parse_nmcli_ssid("no:Cafe\nyes:Home\\:5G\n"),
            Some("Home:5G".into())
        );
    }

    #[test]
    fn nmcli_none_active() {
        assert_eq!(parse_nmcli_ssid("no:Cafe\n"), None);
    }
}
