//! Model files: resumable downloads verified against the catalogue's sha256, and deleting them.
//! A download writes `<dest>.part` and keeps its resume metadata (`{ url, total }`) in `meta`, outside
//! the models dir, so the models dir only ever holds `<id>.gguf` and `<id>.gguf.part`.

use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::StatusCode;
use reqwest::header::{CONTENT_RANGE, HeaderMap, RANGE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

use super::catalogue::CatalogueModel;
use super::rpc_cache;

const GIB: u64 = 1 << 30;
/// At most one progress event per this interval, besides the first and the final one.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// A stalled connection (Wi-Fi gone without a reset) fails after this long without a byte.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
const WRITE_BUFFER: usize = 1 << 20;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DownloadError {
    #[error("not enough disk space ({need_bytes} bytes needed)")]
    NotEnoughDisk { need_bytes: u64 },
    #[error("download failed: {0}")]
    Network(String),
    #[error("the download doesn't match its sha256")]
    HashMismatch,
    #[error("download cancelled")]
    Cancelled,
}

/// Local file errors are reported like network ones: the supervisor retries either.
impl From<io::Error> for DownloadError {
    fn from(e: io::Error) -> Self {
        Self::Network(e.to_string())
    }
}

fn network(e: reqwest::Error) -> DownloadError {
    DownloadError::Network(e.to_string())
}

/// The resume metadata of one download.
#[derive(Serialize, Deserialize)]
struct Meta {
    url: String,
    total: u64,
}

/// The catalogue's models on disk: `<dir>/<id>.gguf`, resume metadata in `<meta_dir>/<id>.json`.
pub struct ModelStore {
    dir: PathBuf,
    meta_dir: PathBuf,
    free_space: fn(&Path) -> io::Result<u64>,
    client: reqwest::Client,
}

impl ModelStore {
    /// `dir` is `<app_data_dir>/models`, `meta_dir` is `<app_data_dir>/downloads`; `free_space` is
    /// `fs4::available_space` outside tests.
    pub fn new(dir: PathBuf, meta_dir: PathBuf, free_space: fn(&Path) -> io::Result<u64>) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(READ_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            dir,
            meta_dir,
            free_space,
            client,
        }
    }

    pub fn path(&self, m: &CatalogueModel) -> PathBuf {
        self.dir.join(format!("{}.gguf", m.id))
    }

    /// Whether the verified file is on disk (only a hash match renames a part to `.gguf`).
    pub fn is_ready(&self, m: &CatalogueModel) -> bool {
        self.path(m).is_file()
    }

    fn meta_path(&self, model_id: &str) -> PathBuf {
        self.meta_dir.join(format!("{model_id}.json"))
    }

    /// Removes the model's `.gguf`, `.gguf.part` and resume metadata, and the RPC tensor cache files
    /// the engine wrote itself (`<app_data_dir>/rpc-cache`, shared by every model, but only a cache:
    /// `rpc_cache::remove_engine_files`). The pre-seeded files of the split looms this machine works
    /// for stay; `rpc_cache::prune` owns them. Returns the bytes freed; missing files are not errors.
    pub fn delete(&self, model_id: &str) -> io::Result<u64> {
        if !is_model_id(model_id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("not a model ID: {model_id:?}"),
            ));
        }
        let gguf = self.dir.join(format!("{model_id}.gguf"));
        let mut freed = 0;
        for path in [part_path(&gguf), gguf, self.meta_path(model_id)] {
            freed += remove_path(&path)?;
        }
        if let Some(data_dir) = self.dir.parent() {
            freed += rpc_cache::remove_engine_files(&data_dir.join("rpc-cache"))?;
        }
        Ok(freed)
    }

    /// The verified model file, downloading (or resuming) it first when it isn't on disk.
    pub async fn ensure(
        &self,
        m: &CatalogueModel,
        cancel: CancellationToken,
        on_progress: impl Fn(u64, u64) + Send + Sync,
    ) -> Result<PathBuf, DownloadError> {
        let path = self.path(m);
        if !self.is_ready(m) {
            download_verified(
                &self.client,
                &m.gguf_url,
                &m.sha256,
                &path,
                &self.meta_path(&m.id),
                self.free_space,
                cancel,
                on_progress,
            )
            .await?;
        }
        Ok(path)
    }
}

/// Downloads `url` to `dest` through `<dest>.part`, resuming a part with a `Range` request, and
/// renames it to `dest` only when its sha256 matches. `on_progress(done, total)` fires on the first
/// chunk, then at most every 250 ms, then once with `(total, total)` after the hash matches.
#[allow(clippy::too_many_arguments)] // The Interfaces block's signature.
pub async fn download_verified(
    client: &reqwest::Client,
    url: &str,
    sha256: &str,
    dest: &Path,
    meta: &Path,
    free_space: fn(&Path) -> io::Result<u64>,
    cancel: CancellationToken,
    on_progress: impl Fn(u64, u64) + Send + Sync,
) -> Result<(), DownloadError> {
    let part = part_path(dest);
    let dir = dest.parent().unwrap_or(Path::new("."));
    tokio::fs::create_dir_all(dir).await?;
    let mut part_len = file_len(&part).await?;
    let mut saved = read_meta(meta).await;
    // A part of another file (the catalogue moved the model to another commit), or longer than its
    // file: start from zero.
    if let Some(m) = &saved
        && (m.url != url || part_len > m.total)
    {
        remove_path(&part)?;
        remove_path(meta)?;
        part_len = 0;
        saved = None;
    }
    // The app quit after the last byte but before the hash finished.
    if let Some(m) = &saved
        && part_len == m.total
    {
        return verify(&part, dest, meta, sha256, m.total, &cancel, &on_progress).await;
    }
    let known_remaining = saved.as_ref().map_or(0, |m| m.total - part_len);
    check_disk(free_space, dir, known_remaining)?;

    let mut request = client.get(url);
    if part_len > 0 {
        request = request.header(RANGE, format!("bytes={part_len}-"));
    }
    let response = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(DownloadError::Cancelled),
        response = request.send() => response.map_err(network)?,
    };
    let (start, total) = match response.status() {
        // `bytes=<len>-` is past the end: the part is already whole.
        StatusCode::RANGE_NOT_SATISFIABLE if part_len > 0 => {
            return verify(&part, dest, meta, sha256, part_len, &cancel, &on_progress).await;
        }
        StatusCode::PARTIAL_CONTENT if part_len > 0 => match content_range(response.headers()) {
            Some((start, total)) if start == part_len => (start, total),
            _ => {
                return Err(DownloadError::Network(
                    "unexpected Content-Range in a 206".into(),
                ));
            }
        },
        // A 200 answers a Range request with the whole file: start over.
        StatusCode::OK => match response.content_length() {
            Some(total) => (0, total),
            None => return Err(DownloadError::Network("no Content-Length".into())),
        },
        status => {
            return Err(DownloadError::Network(format!("HTTP {}", status.as_u16())));
        }
    };
    check_disk(free_space, dir, total - start)?;
    if let Some(meta_dir) = meta.parent() {
        tokio::fs::create_dir_all(meta_dir).await?;
    }
    let saved = Meta {
        url: url.to_owned(),
        total,
    };
    tokio::fs::write(meta, serde_json::to_vec(&saved).map_err(io::Error::from)?).await?;

    let file = if start == 0 {
        tokio::fs::File::create(&part).await?
    } else {
        tokio::fs::OpenOptions::new()
            .append(true)
            .open(&part)
            .await?
    };
    let mut out = BufWriter::with_capacity(WRITE_BUFFER, file);
    let mut stream = response.bytes_stream();
    let mut done = start;
    let mut last_progress: Option<Instant> = None;
    // Every exit flushes what was received, so a resume starts after it.
    let received = async {
        loop {
            let chunk = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(DownloadError::Cancelled),
                chunk = stream.next() => chunk,
            };
            let Some(chunk) = chunk else {
                return Ok(());
            };
            let chunk = chunk.map_err(network)?;
            out.write_all(&chunk).await?;
            done += chunk.len() as u64;
            if last_progress.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY) {
                on_progress(done, total);
                last_progress = Some(Instant::now());
            }
        }
    }
    .await;
    let flushed = out.flush().await;
    received?;
    flushed?;
    drop(out);
    if done != total {
        return Err(DownloadError::Network(format!(
            "the connection closed after {done} of {total} bytes"
        )));
    }
    verify(&part, dest, meta, sha256, total, &cancel, &on_progress).await
}

/// Hashes the whole part off the async threads; a match renames it to `dest`, a mismatch deletes it
/// (and its metadata) so the next attempt starts from zero.
async fn verify(
    part: &Path,
    dest: &Path,
    meta: &Path,
    sha256: &str,
    total: u64,
    cancel: &CancellationToken,
    on_progress: &(impl Fn(u64, u64) + Send + Sync),
) -> Result<(), DownloadError> {
    let path = part.to_owned();
    let token = cancel.clone();
    let digest = tokio::task::spawn_blocking(move || hash_file(&path, &token))
        .await
        .map_err(|e| DownloadError::Network(e.to_string()))??;
    if !digest.eq_ignore_ascii_case(sha256) {
        remove_path(part)?;
        remove_path(meta)?;
        return Err(DownloadError::HashMismatch);
    }
    tokio::fs::rename(part, dest).await?;
    remove_path(meta)?;
    on_progress(total, total);
    Ok(())
}

/// The lowercase hex sha256 of `path`; `Cancelled` stops it between reads.
fn hash_file(path: &Path, cancel: &CancellationToken) -> Result<String, DownloadError> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0; WRITE_BUFFER];
    loop {
        if cancel.is_cancelled() {
            return Err(DownloadError::Cancelled);
        }
        match file.read(&mut buf) {
            Ok(0) => return Ok(hex::encode(hasher.finalize())),
            Ok(n) => hasher.update(&buf[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.into()),
        }
    }
}

/// `free_space(dir)` must cover `remaining` bytes plus 1 GiB.
fn check_disk(
    free_space: fn(&Path) -> io::Result<u64>,
    dir: &Path,
    remaining: u64,
) -> Result<(), DownloadError> {
    let need_bytes = remaining.saturating_add(GIB);
    if free_space(dir)? < need_bytes {
        return Err(DownloadError::NotEnoughDisk { need_bytes });
    }
    Ok(())
}

/// `(start, total)` from `Content-Range: bytes <start>-<end>/<total>`.
fn content_range(headers: &HeaderMap) -> Option<(u64, u64)> {
    let value = headers.get(CONTENT_RANGE)?.to_str().ok()?;
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let (start, end, total): (u64, u64, u64) =
        (start.parse().ok()?, end.parse().ok()?, total.parse().ok()?);
    (start <= end && end < total).then_some((start, total))
}

fn part_path(dest: &Path) -> PathBuf {
    let mut name = dest.as_os_str().to_owned();
    name.push(".part");
    PathBuf::from(name)
}

async fn file_len(path: &Path) -> io::Result<u64> {
    match tokio::fs::metadata(path).await {
        Ok(meta) => Ok(meta.len()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e),
    }
}

/// The metadata in `meta`; `None` when it is missing or unreadable.
async fn read_meta(meta: &Path) -> Option<Meta> {
    let bytes = tokio::fs::read(meta).await.ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Removes a file or a whole directory tree and returns the bytes it held; 0 when it doesn't exist.
fn remove_path(path: &Path) -> io::Result<u64> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    if meta.is_dir() {
        let mut bytes = 0;
        for entry in fs::read_dir(path)? {
            bytes += remove_path(&entry?.path())?;
        }
        fs::remove_dir(path)?;
        Ok(bytes)
    } else {
        fs::remove_file(path)?;
        Ok(meta.len())
    }
}

/// The catalogue's ID rule (`/^[a-z0-9][a-z0-9.-]{1,63}$/`), so an ID can't name a path elsewhere.
fn is_model_id(id: &str) -> bool {
    let id_char = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    let bytes = id.as_bytes();
    (2..=64).contains(&bytes.len())
        && id_char(bytes[0])
        && bytes[1..]
            .iter()
            .all(|&c| id_char(c) || c == b'.' || c == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delete_refuses_a_path_as_model_id() {
        let root = tempfile::tempdir().unwrap();
        let outside = root.path().join("x.gguf");
        fs::write(&outside, [0; 4]).unwrap();
        let models = root.path().join("models");
        fs::create_dir(&models).unwrap();
        let store = ModelStore::new(models, root.path().join("downloads"), |_| Ok(0));
        let err = store.delete("../x").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(outside.exists());
        assert!(is_model_id("qwen3-8b-q4km"));
        assert!(!is_model_id("Qwen3"));
        assert!(!is_model_id(".hidden"));
    }

    #[test]
    fn parses_content_range() {
        let mut headers = HeaderMap::new();
        headers.insert(
            CONTENT_RANGE,
            "bytes 1048576-3145727/3145728".parse().unwrap(),
        );
        assert_eq!(content_range(&headers), Some((1_048_576, 3_145_728)));
        headers.insert(CONTENT_RANGE, "bytes */3145728".parse().unwrap());
        assert_eq!(content_range(&headers), None);
    }
}
