//! This machine's identity, kept in the app data dir and created on first run:
//! `machine-id` (UUID v4 text), `node.key` (the 32 raw iroh secret-key bytes) and
//! `endpoint-key` (the local endpoint's API key). Every write is atomic; a file that can't be
//! read back is kept aside as `<name>.corrupt` and replaced.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use iroh_base::SecretKey;
use tauri::{AppHandle, Manager, Runtime};
use uuid::Uuid;

use crate::paths::AppPaths;

const MACHINE_ID_FILE: &str = "machine-id";
const NODE_KEY_FILE: &str = "node.key";
const API_KEY_FILE: &str = "endpoint-key";

pub struct Identity {
    pub machine_id: String,
    /// `secret_key.public()` in iroh's own `Display`: 64 lowercase hex characters.
    pub node_id: String,
    pub secret_key: SecretKey,
}

/// The identity in the app data dir (`AppPaths`).
pub fn load_or_create<R: Runtime>(app: &AppHandle<R>) -> Result<Identity, String> {
    let paths = app
        .try_state::<AppPaths>()
        .ok_or("the app data dir isn't set up yet")?;
    load_or_create_in(&paths.data_dir).map_err(|e| format!("machine identity: {e}"))
}

pub fn load_or_create_in(dir: &Path) -> io::Result<Identity> {
    fs::create_dir_all(dir)?;
    let machine_id = load_or_create_machine_id(dir)?;
    let secret_key = load_or_create_secret_key(dir)?;
    Ok(Identity {
        machine_id,
        node_id: secret_key.public().to_string(),
        secret_key,
    })
}

/// The local endpoint's API key: `sl-` + base64url (no padding) of 32 random bytes.
pub fn load_or_create_api_key(dir: &Path) -> io::Result<String> {
    fs::create_dir_all(dir)?;
    let path = dir.join(API_KEY_FILE);
    if let Some(bytes) = read_if_exists(&path)? {
        let key = String::from_utf8_lossy(&bytes).trim().to_owned();
        if is_api_key(&key) {
            return Ok(key);
        }
        set_aside(&path, "isn't an API key")?;
    }
    let key = format!("sl-{}", URL_SAFE_NO_PAD.encode(random_bytes()?));
    write_atomic(&path, key.as_bytes(), true)?;
    Ok(key)
}

fn load_or_create_machine_id(dir: &Path) -> io::Result<String> {
    let path = dir.join(MACHINE_ID_FILE);
    if let Some(bytes) = read_if_exists(&path)? {
        if let Ok(id) = Uuid::parse_str(String::from_utf8_lossy(&bytes).trim()) {
            return Ok(id.to_string());
        }
        set_aside(&path, "isn't a UUID")?;
    }
    let id = Uuid::new_v4().to_string();
    write_atomic(&path, id.as_bytes(), false)?;
    Ok(id)
}

fn load_or_create_secret_key(dir: &Path) -> io::Result<SecretKey> {
    let path = dir.join(NODE_KEY_FILE);
    if let Some(bytes) = read_if_exists(&path)? {
        if let Ok(bytes) = <[u8; 32]>::try_from(bytes.as_slice()) {
            return Ok(SecretKey::from_bytes(&bytes));
        }
        set_aside(&path, &format!("is {} bytes, not 32", bytes.len()))?;
    }
    let bytes = random_bytes()?;
    write_atomic(&path, &bytes, true)?;
    Ok(SecretKey::from_bytes(&bytes))
}

fn is_api_key(key: &str) -> bool {
    key.strip_prefix("sl-").is_some_and(|rest| {
        rest.len() == 43
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

fn random_bytes() -> io::Result<[u8; 32]> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(bytes)
}

fn read_if_exists(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().map(OsString::from).unwrap_or_default();
    name.push(suffix);
    path.with_file_name(name)
}

fn set_aside(path: &Path, reason: &str) -> io::Result<()> {
    let aside = with_suffix(path, ".corrupt");
    log::warn!(
        "{} {reason}; kept aside as {} and replaced",
        path.display(),
        aside.display()
    );
    fs::rename(path, aside)
}

/// Writes to `<name>.tmp`, then renames it over `path`. `owner_only` creates it with mode 0600 on Unix.
fn write_atomic(path: &Path, bytes: &[u8], owner_only: bool) -> io::Result<()> {
    let tmp = with_suffix(path, ".tmp");
    // A leftover from a write that never finished; `create_new` below needs it gone.
    if let Err(e) = fs::remove_file(&tmp)
        && e.kind() != ErrorKind::NotFound
    {
        return Err(e);
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    if owner_only {
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    }
    let mut file = options.open(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_node_id(s: &str) -> bool {
        s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }

    fn is_api_key_format(s: &str) -> bool {
        s.strip_prefix("sl-").is_some_and(|rest| {
            rest.len() == 43
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    }

    #[test]
    fn creates_ids_on_first_run() {
        let dir = tempfile::tempdir().unwrap();
        let id = load_or_create_in(dir.path()).unwrap();
        let uuid = Uuid::parse_str(&id.machine_id).unwrap();
        assert_eq!(uuid.get_version(), Some(uuid::Version::Random));
        assert!(is_node_id(&id.node_id), "{}", id.node_id);
    }

    #[test]
    fn returns_the_same_ids_on_the_next_run() {
        let dir = tempfile::tempdir().unwrap();
        let first = load_or_create_in(dir.path()).unwrap();
        let second = load_or_create_in(dir.path()).unwrap();
        assert_eq!(first.machine_id, second.machine_id);
        assert_eq!(first.node_id, second.node_id);
    }

    #[test]
    fn node_id_is_the_iroh_public_key_of_the_stored_secret() {
        let dir = tempfile::tempdir().unwrap();
        let id = load_or_create_in(dir.path()).unwrap();
        let bytes: [u8; 32] = std::fs::read(dir.path().join("node.key"))
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(
            SecretKey::from_bytes(&bytes).public().to_string(),
            id.node_id
        );
    }

    #[test]
    fn corrupt_key_is_kept_aside_and_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let first = load_or_create_in(dir.path()).unwrap();
        std::fs::write(dir.path().join("node.key"), [1, 2, 3, 4, 5]).unwrap();
        let second = load_or_create_in(dir.path()).unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("node.key")).unwrap().len(),
            32
        );
        assert_eq!(
            std::fs::read(dir.path().join("node.key.corrupt")).unwrap(),
            [1, 2, 3, 4, 5]
        );
        assert_eq!(second.machine_id, first.machine_id);
        assert_ne!(second.node_id, first.node_id);
    }

    #[cfg(unix)]
    #[test]
    fn key_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        load_or_create_in(dir.path()).unwrap();
        load_or_create_api_key(dir.path()).unwrap();
        for name in ["node.key", "endpoint-key"] {
            let mode = std::fs::metadata(dir.path().join(name))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
    }

    #[test]
    fn api_key_has_the_format_and_is_stable() {
        let dir = tempfile::tempdir().unwrap();
        let key = load_or_create_api_key(dir.path()).unwrap();
        assert!(is_api_key_format(&key), "{key}");
        assert_eq!(load_or_create_api_key(dir.path()).unwrap(), key);
    }
}
