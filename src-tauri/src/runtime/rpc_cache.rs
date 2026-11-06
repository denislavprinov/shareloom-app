//! A split loom worker's llama.cpp tensor cache. `rpc-server -c` keeps each weight tensor over
//! `HASH_THRESHOLD` that a head uploads as `<LLAMA_CACHE>/rpc/<16-hex FNV-1a of its bytes>`, and a
//! head first asks for a tensor by that hash (`SET_TENSOR_HASH`) and sends the bytes only on a miss.
//! A split loom's worker (lan or internet) pre-seeds that cache from its own GGUF, so the head doesn't
//! upload the worker's layers over the network: `read_tensor_table` reads the GGUF's tensor table,
//! `device_layers` mirrors llama.cpp's layer placement, `select` picks the tensors the engine hashes,
//! `seed` writes them, and `prune` deletes the ones this app wrote (listed in `seeded.json`) that no
//! loom keeps. Files the engine wrote itself (a head's uploads, of tensors a pre-seed missed) are
//! never listed.

use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File};
#[cfg(any(test, feature = "test-harness"))]
use std::io::BufWriter;
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context as _, bail, ensure};
use uuid::Uuid;

use super::sidecar::Ngl;

/// The engine hashes a weight tensor larger than this (`HASH_THRESHOLD` in `ggml-rpc.cpp`).
pub const HASH_THRESHOLD: u64 = 10 * 1024 * 1024;
/// `rpc-server` keeps its cache in `<LLAMA_CACHE>/rpc`.
pub const CACHE_SUBDIR: &str = "rpc";

/// The hashes this app wrote into a cache dir, as a JSON array.
const INDEX: &str = "seeded.json";
/// The copy buffer of `seed`.
const CHUNK: usize = 4 * 1024 * 1024;
const OUTPUT: &str = "output.weight";
const TOKEN_EMBD: &str = "token_embd.weight";

const GGUF_MAGIC: &[u8; 4] = b"GGUF";
const GGUF_DEFAULT_ALIGNMENT: u64 = 32;
const GGUF_ALIGNMENT_KEY: &str = "general.alignment";
const GGUF_U32: u32 = 4;
const GGUF_STRING: u32 = 8;
const GGUF_ARRAY: u32 = 9;
/// `GGML_MAX_DIMS`.
const GGML_MAX_DIMS: u32 = 4;

/// The engine's cache dir for this app's data dir: `LLAMA_CACHE` is `<data_dir>/rpc-cache`
/// (`sidecar::spawn_env`), so `<data_dir>/rpc-cache/rpc`.
pub fn cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("rpc-cache").join(CACHE_SUBDIR)
}

/// 64-bit FNV-1a, the engine's `fnv_hash`, fed in pieces.
#[derive(Debug, Clone)]
pub struct Fnv1a64(u64);

impl Fnv1a64 {
    const OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;

    pub fn new() -> Self {
        Self(Self::OFFSET_BASIS)
    }

    pub fn update(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 ^= u64::from(b);
            self.0 = self.0.wrapping_mul(Self::PRIME);
        }
    }

    pub fn finish(self) -> u64 {
        self.0
    }
}

impl Default for Fnv1a64 {
    fn default() -> Self {
        Self::new()
    }
}

/// A cache file's name: the hash as 16 lowercase hex digits (`%016" PRIx64`).
pub fn hash_name(hash: u64) -> String {
    format!("{hash:016x}")
}

/// One entry of a GGUF tensor table. `offset` is absolute in the file; `nbytes` is 0 for a ggml type
/// this module doesn't know.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TensorInfo {
    pub name: String,
    pub type_id: u32,
    pub dims: Vec<u64>,
    pub nbytes: u64,
    pub offset: u64,
}

/// `(elements per block, bytes per block)` of a ggml type (`ggml-common.h`).
fn block_size(type_id: u32) -> Option<(u64, u64)> {
    Some(match type_id {
        0 => (1, 4),      // F32
        1 => (1, 2),      // F16
        2 => (32, 18),    // Q4_0
        3 => (32, 20),    // Q4_1
        6 => (32, 22),    // Q5_0
        7 => (32, 24),    // Q5_1
        8 => (32, 34),    // Q8_0
        10 => (256, 84),  // Q2_K
        11 => (256, 110), // Q3_K
        12 => (256, 144), // Q4_K
        13 => (256, 176), // Q5_K
        14 => (256, 210), // Q6_K
        15 => (256, 292), // Q8_K
        20 => (32, 18),   // IQ4_NL
        23 => (256, 136), // IQ4_XS
        24 => (1, 1),     // I8
        25 => (1, 2),     // I16
        26 => (1, 4),     // I32
        27 => (1, 8),     // I64
        28 => (1, 8),     // F64
        30 => (1, 2),     // BF16
        39 => (32, 17),   // MXFP4
        _ => return None,
    })
}

/// A tensor's size as ggml lays it out: whole blocks along the first dimension, times the rest.
fn tensor_nbytes(name: &str, dims: &[u64], type_id: u32) -> anyhow::Result<u64> {
    let Some((blck, bytes)) = block_size(type_id) else {
        log::warn!("tensor {name}: unknown ggml type {type_id}, not pre-seeded");
        return Ok(0);
    };
    let ne0 = dims.first().copied().unwrap_or(1);
    ensure!(
        ne0 % blck == 0,
        "tensor {name}: {ne0} is not a multiple of the block size {blck}"
    );
    (ne0 / blck)
        .checked_mul(bytes)
        .and_then(|row| dims.iter().skip(1).try_fold(row, |n, &d| n.checked_mul(d)))
        .with_context(|| format!("tensor {name} is too large"))
}

/// A bounds-checked little-endian reader over a GGUF header.
struct Reader {
    inner: BufReader<File>,
    pos: u64,
    len: u64,
}

impl Reader {
    fn left(&self) -> u64 {
        self.len.saturating_sub(self.pos)
    }

    fn array<const N: usize>(&mut self) -> anyhow::Result<[u8; N]> {
        let mut buf = [0; N];
        self.inner
            .read_exact(&mut buf)
            .context("the GGUF header is truncated")?;
        self.pos += N as u64;
        Ok(buf)
    }

    fn u32(&mut self) -> anyhow::Result<u32> {
        Ok(u32::from_le_bytes(self.array()?))
    }

    fn u64(&mut self) -> anyhow::Result<u64> {
        Ok(u64::from_le_bytes(self.array()?))
    }

    fn skip(&mut self, n: u64) -> anyhow::Result<()> {
        ensure!(n <= self.left(), "the GGUF header is truncated");
        self.inner.seek_relative(i64::try_from(n)?)?;
        self.pos += n;
        Ok(())
    }

    fn string(&mut self) -> anyhow::Result<String> {
        let n = self.u64()?;
        ensure!(n <= self.left(), "the GGUF header is truncated");
        let mut buf = vec![0; usize::try_from(n)?];
        self.inner
            .read_exact(&mut buf)
            .context("the GGUF header is truncated")?;
        self.pos += n;
        Ok(String::from_utf8_lossy(&buf).into_owned())
    }

    fn skip_value(&mut self, value_type: u32) -> anyhow::Result<()> {
        if let Some(n) = scalar_size(value_type) {
            return self.skip(n);
        }
        match value_type {
            GGUF_STRING => {
                let n = self.u64()?;
                self.skip(n)
            }
            GGUF_ARRAY => {
                let elem = self.u32()?;
                let count = self.u64()?;
                if let Some(n) = scalar_size(elem) {
                    self.skip(count.checked_mul(n).context("a GGUF array is too large")?)
                } else if elem == GGUF_STRING {
                    for _ in 0..count {
                        let n = self.u64()?;
                        self.skip(n)?;
                    }
                    Ok(())
                } else {
                    bail!("unsupported GGUF array of type {elem}")
                }
            }
            _ => bail!("unknown GGUF value type {value_type}"),
        }
    }
}

/// The size of a fixed-size GGUF value type.
fn scalar_size(value_type: u32) -> Option<u64> {
    match value_type {
        0 | 1 | 7 => Some(1), // u8, i8, bool
        2 | 3 => Some(2),     // u16, i16
        4..=6 => Some(4),     // u32, i32, f32
        10..=12 => Some(8),   // u64, i64, f64
        _ => None,
    }
}

/// Reads the tensor table of a GGUF v2 or v3 file: each tensor's name, type, dims, size and absolute
/// data offset (the data starts at the next multiple of `general.alignment`, default 32).
pub fn read_tensor_table(path: &Path) -> anyhow::Result<Vec<TensorInfo>> {
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let len = file.metadata()?.len();
    let mut r = Reader {
        inner: BufReader::new(file),
        pos: 0,
        len,
    };
    ensure!(
        &r.array::<4>()? == GGUF_MAGIC,
        "{} is not a GGUF file",
        path.display()
    );
    let version = r.u32()?;
    ensure!(
        matches!(version, 2 | 3),
        "unsupported GGUF version {version}"
    );
    let n_tensors = r.u64()?;
    let n_kv = r.u64()?;
    let mut alignment = GGUF_DEFAULT_ALIGNMENT;
    for _ in 0..n_kv {
        let key = r.string()?;
        let value_type = r.u32()?;
        if key == GGUF_ALIGNMENT_KEY {
            ensure!(value_type == GGUF_U32, "{GGUF_ALIGNMENT_KEY} is not a u32");
            alignment = u64::from(r.u32()?);
            ensure!(
                alignment.is_power_of_two(),
                "{GGUF_ALIGNMENT_KEY} {alignment} is not a power of two"
            );
        } else {
            r.skip_value(value_type)?;
        }
    }
    let mut tensors = Vec::new();
    for _ in 0..n_tensors {
        let name = r.string()?;
        let n_dims = r.u32()?;
        ensure!(
            n_dims <= GGML_MAX_DIMS,
            "tensor {name} has {n_dims} dimensions"
        );
        let dims = (0..n_dims)
            .map(|_| r.u64())
            .collect::<anyhow::Result<Vec<_>>>()?;
        let type_id = r.u32()?;
        let offset = r.u64()?;
        let nbytes = tensor_nbytes(&name, &dims, type_id)?;
        tensors.push(TensorInfo {
            name,
            type_id,
            dims,
            nbytes,
            offset,
        });
    }
    let data_start = r
        .pos
        .checked_next_multiple_of(alignment)
        .context("the GGUF header is too large")?;
    for t in &mut tensors {
        t.offset = data_start
            .checked_add(t.offset)
            .with_context(|| format!("tensor {} has a bad offset", t.name))?;
    }
    Ok(tensors)
}

/// The repeating layers (`blk.<il>`) one llama.cpp device holds, and whether it holds the output layer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayerSet {
    pub layers: Vec<u32>,
    pub output: bool,
}

/// The layers llama.cpp puts on `device` (an index into `-dev` and `-ts`) for a model of `n_layer`
/// repeating layers, as `get_layer_buft_list` in `llama-model.cpp` does it: the output layer is layer
/// `n_layer`, the first `n_layer + 1 - ngl` layers stay on the CPU, and each other layer goes to the
/// device whose cumulative `-ts` share (f32) first exceeds its position. An all-zero split (llama.cpp
/// then splits by free memory) counts as even.
pub fn device_layers(n_layer: u32, ngl: Ngl, tensor_split: &[u32], device: usize) -> LayerSet {
    let n_layer_all = n_layer.saturating_add(1);
    let n_gpu = match ngl {
        Ngl::All => n_layer_all,
        Ngl::Layers(n) => n,
    };
    let i_gpu_start = n_layer_all.saturating_sub(n_gpu);
    let act = if tensor_split.is_empty() {
        0
    } else {
        n_gpu.min(n_layer_all)
    };
    let splits = split_points(tensor_split);
    let mut set = LayerSet {
        layers: Vec::new(),
        output: false,
    };
    for il in i_gpu_start..=n_layer {
        if il - i_gpu_start >= act {
            continue;
        }
        let at = (il - i_gpu_start) as f32 / act as f32;
        // `std::upper_bound`: the first split point above `at`.
        if splits.partition_point(|&s| s <= at) != device {
            continue;
        }
        if il == n_layer {
            set.output = true;
        } else {
            set.layers.push(il);
        }
    }
    set
}

/// The cumulative normalised `-ts` shares, in f32 as llama.cpp sums them.
fn split_points(tensor_split: &[u32]) -> Vec<f32> {
    let mut sum = 0.0f32;
    let mut points: Vec<f32> = tensor_split
        .iter()
        .map(|&s| {
            sum += s as f32;
            sum
        })
        .collect();
    let n = points.len() as f32;
    for (i, p) in points.iter_mut().enumerate() {
        *p = if sum > 0.0 {
            *p / sum
        } else {
            (i + 1) as f32 / n
        };
    }
    points
}

/// The first and last repeating layer of a set, `None` when it holds none.
pub fn range_of(set: &LayerSet) -> Option<[u32; 2]> {
    Some([*set.layers.iter().min()?, *set.layers.iter().max()?])
}

/// The `il` of a `blk.<il>.` tensor name.
fn layer_of(name: &str) -> Option<u32> {
    let (index, _) = name.strip_prefix("blk.")?.split_once('.')?;
    let il: u32 = index.parse().ok()?;
    (il.to_string() == index).then_some(il)
}

/// The tensor a split's head keeps: `output.weight`, or the embedding a tied model uses for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputTensor {
    pub name: &'static str,
    pub nbytes: u64,
}

/// `output.weight` when the table has it, else `token_embd.weight`, else `None`.
pub fn output_tensor(tensors: &[TensorInfo]) -> Option<OutputTensor> {
    let find = |name: &'static str| {
        tensors
            .iter()
            .find(|t| t.name == name)
            .map(|t| OutputTensor {
                name,
                nbytes: t.nbytes,
            })
    };
    find(OUTPUT).or_else(|| find(TOKEN_EMBD))
}

/// The tensor the head of a split on this model file keeps (blocking IO). A table that can't be read
/// is a warning and `None`: the head then leaves the tensor on its last worker, as an older head does.
pub fn head_output_tensor(path: &Path) -> Option<OutputTensor> {
    match read_tensor_table(path) {
        Ok(tensors) => output_tensor(&tensors),
        Err(e) => {
            log::warn!("{}: no tensor table: {e:#}", path.display());
            None
        }
    }
}

/// The tensors of `set` the engine looks up by hash, in table order: those over `HASH_THRESHOLD` in one
/// of its layers, and with the output layer `output.weight`, or `token_embd.weight` when the model has
/// no `output.weight` (llama.cpp loads tied embeddings again on the output device).
pub fn select<'a>(tensors: &'a [TensorInfo], set: &LayerSet) -> Vec<&'a TensorInfo> {
    let output = output_tensor(tensors).map(|o| o.name);
    tensors
        .iter()
        .filter(|t| t.nbytes > HASH_THRESHOLD)
        .filter(|t| {
            layer_of(&t.name).is_some_and(|il| set.layers.contains(&il))
                || (set.output && output == Some(t.name.as_str()))
        })
        .collect()
}

/// What one `seed` did: the hashes of the selected tensors (in table order, each once), how many cache
/// files it wrote and their bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seeded {
    pub hashes: Vec<String>,
    pub written: usize,
    pub bytes_written: u64,
}

/// Pre-seeds the engine's cache `dir` (created if missing) with the tensors of `set` from `model`
/// (blocking IO). Each tensor is read once, hashed while it is copied to `<dir>/.<uuid>.part` and
/// synced, then the part is dropped when `<dir>/<hash>` already has the tensor's length, or renamed to
/// `<hash>`; so the engine never sees a short file under a hash name (it checks neither length nor
/// hash). Every file it renames into place is added to `seeded.json` (temp file, then rename).
/// `seed` and `prune` are not safe to run concurrently on one dir: the caller serialises them.
pub fn seed(model: &Path, dir: &Path, set: &LayerSet) -> anyhow::Result<Seeded> {
    let tensors = read_tensor_table(model)?;
    let chosen = select(&tensors, set);
    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let mut file = File::open(model).with_context(|| format!("open {}", model.display()))?;
    let mut index = read_index(dir)?.unwrap_or_default();
    let mut buf = vec![0; CHUNK];
    let mut seeded = Seeded {
        hashes: Vec::new(),
        written: 0,
        bytes_written: 0,
    };
    for t in chosen {
        let part = part_path(dir);
        let hash = copy_hashed(&mut file, t, &part, &mut buf)
            .inspect_err(|_| {
                let _ = fs::remove_file(&part);
            })
            .with_context(|| format!("pre-seed {} from {}", t.name, model.display()))?;
        let name = hash_name(hash);
        let dest = dir.join(&name);
        if fs::metadata(&dest).is_ok_and(|m| m.is_file() && m.len() == t.nbytes) {
            fs::remove_file(&part).with_context(|| format!("remove {}", part.display()))?;
        } else {
            fs::rename(&part, &dest)
                .inspect_err(|_| {
                    let _ = fs::remove_file(&part);
                })
                .with_context(|| format!("rename to {}", dest.display()))?;
            seeded.written += 1;
            seeded.bytes_written += t.nbytes;
            if index.insert(name.clone()) {
                write_index(dir, &index)
                    .with_context(|| format!("write {}", dir.join(INDEX).display()))?;
            }
        }
        if !seeded.hashes.contains(&name) {
            seeded.hashes.push(name);
        }
    }
    Ok(seeded)
}

/// Copies one tensor from `model` to a new file `part`, hashing it on the way, and syncs the part.
fn copy_hashed(model: &mut File, t: &TensorInfo, part: &Path, buf: &mut [u8]) -> io::Result<u64> {
    model.seek(SeekFrom::Start(t.offset))?;
    let mut out = File::create_new(part)?;
    let mut hasher = Fnv1a64::new();
    let mut left = t.nbytes;
    while left > 0 {
        let n = left.min(buf.len() as u64) as usize;
        model.read_exact(&mut buf[..n])?;
        hasher.update(&buf[..n]);
        out.write_all(&buf[..n])?;
        left -= n as u64;
    }
    out.sync_all()?;
    Ok(hasher.finish())
}

/// Deletes from the cache `dir` every `.part` file and every file listed in `seeded.json` that isn't
/// in `keep`, and drops those from the index; returns how many files it deleted. A missing dir or
/// index is nothing to delete, and files the index doesn't list (the engine's own) are never touched.
pub fn prune(dir: &Path, keep: &HashSet<String>) -> io::Result<usize> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let mut removed = 0;
    for entry in entries {
        let entry = entry?;
        let is_part = entry
            .file_name()
            .to_str()
            .is_some_and(|n| n.starts_with('.') && n.ends_with(".part"));
        if is_part && entry.file_type()?.is_file() {
            removed += remove_counted(&entry.path())?;
        }
    }
    let Some(index) = read_index(dir)? else {
        return Ok(removed);
    };
    let (kept, gone): (BTreeSet<String>, BTreeSet<String>) =
        index.into_iter().partition(|h| keep.contains(h));
    for hash in &gone {
        removed += remove_counted(&dir.join(hash))?;
    }
    if !gone.is_empty() {
        write_index(dir, &kept)?;
    }
    Ok(removed)
}

/// Removes what the engine wrote itself under `cache_root` (`<data_dir>/rpc-cache`, its `LLAMA_CACHE`):
/// everything but the `rpc/` dir, and inside it every hash-named file `seeded.json` doesn't list (a
/// head's uploads). The pre-seeded files, the index and the dot-files (`prune` owns the `.part`s)
/// stay. Returns the bytes freed; a missing dir frees nothing.
pub fn remove_engine_files(cache_root: &Path) -> io::Result<u64> {
    let entries = match fs::read_dir(cache_root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let mut freed = 0;
    for entry in entries {
        let entry = entry?;
        if entry.file_name() == CACHE_SUBDIR && entry.file_type()?.is_dir() {
            continue;
        }
        freed += remove_tree(&entry.path())?;
    }
    let dir = cache_root.join(CACHE_SUBDIR);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(freed),
        Err(e) => return Err(e),
    };
    let index = read_index(&dir)?.unwrap_or_default();
    for entry in entries {
        let entry = entry?;
        let engine_file = entry
            .file_name()
            .to_str()
            .is_some_and(|n| is_hash_name(n) && !index.contains(n));
        if engine_file && entry.file_type()?.is_file() {
            freed += remove_tree(&entry.path())?;
        }
    }
    Ok(freed)
}

/// Removes a file, or a dir with everything in it (never following a link); returns the bytes freed.
fn remove_tree(path: &Path) -> io::Result<u64> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    if meta.is_dir() {
        let mut freed = 0;
        for entry in fs::read_dir(path)? {
            freed += remove_tree(&entry?.path())?;
        }
        fs::remove_dir(path)?;
        Ok(freed)
    } else {
        match fs::remove_file(path) {
            Ok(()) => Ok(meta.len()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
            Err(e) => Err(e),
        }
    }
}

fn remove_counted(path: &Path) -> io::Result<usize> {
    match fs::remove_file(path) {
        Ok(()) => Ok(1),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e),
    }
}

/// A fresh temp name in `dir`; the engine opens only hash names, and `prune` deletes leftovers.
fn part_path(dir: &Path) -> PathBuf {
    dir.join(format!(".{}.part", Uuid::new_v4()))
}

/// Whether `name` is a cache file name: 16 lowercase hex digits.
fn is_hash_name(name: &str) -> bool {
    name.len() == 16 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The hashes in `<dir>/seeded.json`, `None` when there is no index. Entries that aren't hash names
/// are dropped, so a damaged index can never name a path outside the cache; an unreadable one counts
/// as empty.
fn read_index(dir: &Path) -> io::Result<Option<BTreeSet<String>>> {
    let path = dir.join(INDEX);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    match serde_json::from_slice::<Vec<String>>(&bytes) {
        Ok(hashes) => Ok(Some(
            hashes.into_iter().filter(|h| is_hash_name(h)).collect(),
        )),
        Err(e) => {
            log::warn!("{}: {e}; starting a new index", path.display());
            Ok(Some(BTreeSet::new()))
        }
    }
}

/// Replaces `<dir>/seeded.json` through a temp file and a rename.
fn write_index(dir: &Path, index: &BTreeSet<String>) -> io::Result<()> {
    let part = part_path(dir);
    let json = serde_json::to_vec(index)?;
    fs::write(&part, json)
        .and_then(|()| fs::rename(&part, dir.join(INDEX)))
        .inspect_err(|_| {
            let _ = fs::remove_file(&part);
        })
}

/// A copy of the GGUF `src` at `dst` without the tensor `name`, as a tied model's file looks: the header
/// rewritten and the other tensors at consecutive padded offsets, since the GGUF reader rejects gaps.
#[cfg(any(test, feature = "test-harness"))]
pub fn gguf_without_tensor(src: &Path, dst: &Path, name: &str) -> anyhow::Result<()> {
    let tensors = read_tensor_table(src)?;
    ensure!(
        tensors.iter().any(|t| t.name == name),
        "{} has no tensor {name}",
        src.display()
    );
    ensure!(
        tensors.iter().all(|t| t.nbytes > 0),
        "{}: a tensor of unknown size",
        src.display()
    );
    let mut file = File::open(src).with_context(|| format!("open {}", src.display()))?;
    let len = file.metadata()?.len();
    let mut r = Reader {
        inner: BufReader::new(file.try_clone()?),
        pos: 0,
        len,
    };
    let magic_version = r.array::<8>()?;
    let n_tensors = r.u64()?;
    let n_kv = r.u64()?;
    let kv_start = r.pos;
    let mut alignment = GGUF_DEFAULT_ALIGNMENT;
    for _ in 0..n_kv {
        let key = r.string()?;
        let value_type = r.u32()?;
        if key == GGUF_ALIGNMENT_KEY {
            alignment = u64::from(r.u32()?);
        } else {
            r.skip_value(value_type)?;
        }
    }
    let mut kv = vec![0; usize::try_from(r.pos - kv_start)?];
    file.seek(SeekFrom::Start(kv_start))?;
    file.read_exact(&mut kv)?;

    let mut head = Vec::new();
    head.extend_from_slice(&magic_version);
    head.extend_from_slice(&(n_tensors - 1).to_le_bytes());
    head.extend_from_slice(&n_kv.to_le_bytes());
    head.extend_from_slice(&kv);
    let kept: Vec<&TensorInfo> = tensors.iter().filter(|t| t.name != name).collect();
    let mut offset = 0u64;
    for t in &kept {
        head.extend_from_slice(&(t.name.len() as u64).to_le_bytes());
        head.extend_from_slice(t.name.as_bytes());
        head.extend_from_slice(&(t.dims.len() as u32).to_le_bytes());
        for d in &t.dims {
            head.extend_from_slice(&d.to_le_bytes());
        }
        head.extend_from_slice(&t.type_id.to_le_bytes());
        head.extend_from_slice(&offset.to_le_bytes());
        offset = (offset + t.nbytes).next_multiple_of(alignment);
    }
    head.resize(
        usize::try_from((head.len() as u64).next_multiple_of(alignment))?,
        0,
    );

    let mut out =
        BufWriter::new(File::create(dst).with_context(|| format!("create {}", dst.display()))?);
    out.write_all(&head)?;
    for t in &kept {
        file.seek(SeekFrom::Start(t.offset))?;
        let copied = io::copy(&mut (&mut file).take(t.nbytes), &mut out)?;
        ensure!(
            copied == t.nbytes,
            "{}: read {copied} of {} bytes",
            t.name,
            t.nbytes
        );
        let pad = t.nbytes.next_multiple_of(alignment) - t.nbytes;
        out.write_all(&vec![0; usize::try_from(pad)?])?;
    }
    out.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::fs::{self, File};
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::path::Path;

    use super::super::sidecar::Ngl;
    use super::*;

    const F32: u32 = 0;

    fn fnv(bytes: &[u8]) -> u64 {
        let mut hasher = Fnv1a64::new();
        hasher.update(bytes);
        hasher.finish()
    }

    fn fnv_chunks(bytes: &[u8], size: usize) -> u64 {
        let mut hasher = Fnv1a64::new();
        for chunk in bytes.chunks(size) {
            hasher.update(chunk);
        }
        hasher.finish()
    }

    fn put_str(out: &mut Vec<u8>, s: &str) {
        out.extend_from_slice(&(s.len() as u64).to_le_bytes());
        out.extend_from_slice(s.as_bytes());
    }

    fn pad32(n: u64) -> u64 {
        n.div_ceil(32) * 32
    }

    /// The data size the writer lays out: the real size for a known type, 32 bytes for an unknown one.
    fn data_len(dims: &[u64], type_id: u32) -> u64 {
        block_size(type_id).map_or(32, |(blck, bytes)| {
            dims[0] / blck * bytes * dims[1..].iter().product::<u64>()
        })
    }

    /// A v3 GGUF: magic, version, counts, one KV `general.alignment` = u32 32, the tensor infos, then
    /// each tensor's data (`fill` repeated) at the next multiple of 32. `sparse` writes the header and
    /// the tensor infos only and sets the file to its full length.
    fn write_gguf(path: &Path, tensors: &[(&str, &[u64], u32, u8)], sparse: bool) {
        let mut head = Vec::new();
        head.extend_from_slice(b"GGUF");
        head.extend_from_slice(&3u32.to_le_bytes());
        head.extend_from_slice(&(tensors.len() as u64).to_le_bytes());
        head.extend_from_slice(&1u64.to_le_bytes());
        put_str(&mut head, "general.alignment");
        head.extend_from_slice(&4u32.to_le_bytes());
        head.extend_from_slice(&32u32.to_le_bytes());
        let mut offset = 0u64;
        let mut layout = Vec::new();
        for (name, dims, type_id, _) in tensors {
            put_str(&mut head, name);
            head.extend_from_slice(&(dims.len() as u32).to_le_bytes());
            for d in *dims {
                head.extend_from_slice(&d.to_le_bytes());
            }
            head.extend_from_slice(&type_id.to_le_bytes());
            head.extend_from_slice(&offset.to_le_bytes());
            let len = data_len(dims, *type_id);
            layout.push((offset, len));
            offset += pad32(len);
        }
        let data_start = pad32(head.len() as u64);
        let mut file = File::create(path).unwrap();
        file.write_all(&head).unwrap();
        if sparse {
            file.set_len(data_start + offset).unwrap();
            return;
        }
        for ((_, _, _, fill), (rel, len)) in tensors.iter().zip(layout) {
            file.seek(SeekFrom::Start(data_start + rel)).unwrap();
            file.write_all(&vec![*fill; len as usize]).unwrap();
        }
        file.set_len(data_start + offset).unwrap();
    }

    fn tensor_bytes(path: &Path, t: &TensorInfo) -> Vec<u8> {
        let mut file = File::open(path).unwrap();
        file.seek(SeekFrom::Start(t.offset)).unwrap();
        let mut bytes = vec![0; t.nbytes as usize];
        file.read_exact(&mut bytes).unwrap();
        bytes
    }

    fn set(layers: &[u32], output: bool) -> LayerSet {
        LayerSet {
            layers: layers.to_vec(),
            output,
        }
    }

    fn info(name: &str, dims: &[u64]) -> TensorInfo {
        TensorInfo {
            name: name.to_owned(),
            type_id: F32,
            dims: dims.to_vec(),
            nbytes: dims.iter().product::<u64>() * 4,
            offset: 0,
        }
    }

    fn names(tensors: Vec<&TensorInfo>) -> Vec<&str> {
        tensors.iter().map(|t| t.name.as_str()).collect()
    }

    fn dir_names(dir: &Path) -> HashSet<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    }

    fn index(dir: &Path) -> Vec<String> {
        let mut hashes: Vec<String> =
            serde_json::from_slice(&fs::read(dir.join("seeded.json")).unwrap()).unwrap();
        hashes.sort();
        hashes
    }

    /// Two tensors just above the threshold (F32 `[1024, 2600]` = 10,649,600 bytes) with different
    /// fill bytes, and a small one between them.
    fn seed_model(path: &Path) {
        write_gguf(
            path,
            &[
                ("blk.3.attn_q.weight", &[1024, 2600], F32, 0x11),
                ("blk.3.attn_norm.weight", &[1024], F32, 0x22),
                ("output.weight", &[1024, 2600], F32, 0x33),
            ],
            false,
        );
    }

    #[test]
    fn fnv1a64_vectors() {
        assert_eq!(hash_name(Fnv1a64::new().finish()), "cbf29ce484222325");
        assert_eq!(hash_name(fnv(b"a")), "af63dc4c8601ec8c");
        assert_eq!(hash_name(fnv(b"foobar")), "85944171f73967e8");
        assert_eq!(fnv_chunks(b"foobar", 2), fnv(b"foobar")); // 3 updates equal one
    }

    #[test]
    fn tensor_table_sizes_and_offsets() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("table.gguf");
        write_gguf(
            &path,
            &[
                ("token_embd.weight", &[288, 32000], 0, 1),
                ("blk.0.attn_q.weight", &[288, 32000], 2, 2),
                ("blk.1.attn_q.weight", &[4096, 4096], 12, 3),
                ("blk.2.ffn_up_exps.weight", &[2880, 32, 2880], 39, 4),
                ("odd", &[8], 99, 5),
            ],
            true,
        );
        let infos = read_tensor_table(&path).unwrap();
        let sizes: Vec<(&str, &[u64], u32, u64)> = infos
            .iter()
            .map(|t| (t.name.as_str(), t.dims.as_slice(), t.type_id, t.nbytes))
            .collect();
        assert_eq!(
            sizes,
            [
                ("token_embd.weight", &[288, 32000][..], 0, 36_864_000),
                ("blk.0.attn_q.weight", &[288, 32000][..], 2, 5_184_000),
                ("blk.1.attn_q.weight", &[4096, 4096][..], 12, 9_437_184),
                (
                    "blk.2.ffn_up_exps.weight",
                    &[2880, 32, 2880][..],
                    39,
                    2880 * 32 * 2880 / 32 * 17
                ),
                ("odd", &[8][..], 99, 0),
            ]
        );
        assert!(infos.iter().all(|t| t.offset % 32 == 0));
        assert!(infos.windows(2).all(|w| w[0].offset < w[1].offset));
    }

    #[test]
    fn device_layers_matches_llama_cpp() {
        assert_eq!(device_layers(6, Ngl::All, &[3, 3], 1), set(&[4, 5], true));
        assert_eq!(
            device_layers(6, Ngl::All, &[3, 3], 0),
            set(&(0..=3).collect::<Vec<_>>(), false)
        );
        assert_eq!(
            device_layers(36, Ngl::All, &[18, 18], 0),
            set(&(0..=18).collect::<Vec<_>>(), false)
        );
        // CPU-only head keeps 0–18
        assert_eq!(
            device_layers(36, Ngl::Layers(18), &[18], 0),
            set(&(19..=35).collect::<Vec<_>>(), true)
        );
        assert_eq!(
            device_layers(36, Ngl::All, &[12, 12, 12], 1),
            set(&(13..=24).collect::<Vec<_>>(), false)
        );
        assert_eq!(
            device_layers(36, Ngl::All, &[12, 12, 12], 2),
            set(&(25..=35).collect::<Vec<_>>(), true)
        );
        assert_eq!(
            range_of(&LayerSet {
                layers: vec![4, 5],
                output: true
            }),
            Some([4, 5])
        );
        assert_eq!(
            range_of(&LayerSet {
                layers: vec![],
                output: false
            }),
            None
        );
    }

    #[test]
    fn select_takes_layer_tensors_above_threshold_and_the_output() {
        let t = vec![
            info("blk.3.attn_q.weight", &[2048, 2048]),
            info("blk.3.attn_norm.weight", &[2048]),
            info("blk.4.attn_q.weight", &[2048, 2048]),
            info("token_embd.weight", &[2048, 8192]),
            info("output.weight", &[2048, 8192]),
        ];
        let without_output: Vec<TensorInfo> = t
            .iter()
            .filter(|t| t.name != "output.weight")
            .cloned()
            .collect();
        assert_eq!(
            names(select(&t, &set(&[3], false))),
            ["blk.3.attn_q.weight"]
        );
        assert_eq!(
            names(select(&t, &set(&[4], true))),
            ["blk.4.attn_q.weight", "output.weight"]
        );
        assert_eq!(
            names(select(&without_output, &set(&[4], true))),
            ["blk.4.attn_q.weight", "token_embd.weight"]
        );
        assert_eq!(
            names(select(&without_output, &set(&[4], false))),
            ["blk.4.attn_q.weight"]
        );
    }

    #[test]
    fn output_tensor_is_output_weight_or_the_tied_embedding() {
        let t = vec![
            info("token_embd.weight", &[2048, 8192]),
            info("output.weight", &[2048, 4096]),
        ];
        assert_eq!(
            output_tensor(&t),
            Some(OutputTensor {
                name: "output.weight",
                nbytes: 2048 * 4096 * 4
            })
        );
        assert_eq!(
            output_tensor(&t[..1]),
            Some(OutputTensor {
                name: "token_embd.weight",
                nbytes: 2048 * 8192 * 4
            })
        );
        assert_eq!(output_tensor(&[info("blk.0.attn_q.weight", &[8])]), None);
    }

    /// `None` is the head leaving the tensor on its last worker, never a dead loom.
    #[test]
    fn head_output_tensor_reads_the_table_or_gives_none() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(head_output_tensor(&root.path().join("missing.gguf")), None);

        let garbage = root.path().join("garbage.gguf");
        fs::write(&garbage, b"this is not a gguf file").unwrap();
        assert_eq!(head_output_tensor(&garbage), None);

        let model = root.path().join("model.gguf");
        seed_model(&model);
        assert_eq!(
            head_output_tensor(&model),
            Some(OutputTensor {
                name: "output.weight",
                nbytes: 10_649_600
            })
        );
    }

    #[test]
    fn seed_writes_hash_named_files_atomically() {
        let root = tempfile::tempdir().unwrap();
        let gguf = root.path().join("model.gguf");
        seed_model(&gguf);
        let dir = root.path().join("rpc-cache").join("rpc");
        let tensors = read_tensor_table(&gguf).unwrap();
        let chosen: Vec<&TensorInfo> = select(&tensors, &set(&[3], true));
        assert_eq!(
            names(chosen.clone()),
            ["blk.3.attn_q.weight", "output.weight"]
        );

        let first = seed(&gguf, &dir, &set(&[3], true)).unwrap();
        assert_eq!(first.written, 2);
        assert_eq!(first.bytes_written, 2 * 10_649_600);
        let mut expected = Vec::new();
        for t in &chosen {
            let bytes = tensor_bytes(&gguf, t);
            let name = hash_name(fnv(&bytes));
            assert_eq!(fs::metadata(dir.join(&name)).unwrap().len(), t.nbytes);
            assert_eq!(fs::read(dir.join(&name)).unwrap(), bytes);
            expected.push(name);
        }
        assert_eq!(first.hashes, expected);
        assert!(!dir_names(&dir).iter().any(|n| n.ends_with(".part")));
        let mut sorted = expected.clone();
        sorted.sort();
        assert_eq!(index(&dir), sorted);

        let second = seed(&gguf, &dir, &set(&[3], true)).unwrap();
        assert_eq!(second.written, 0);
        assert_eq!(second.hashes, first.hashes);

        // An interrupted copy from an older build, and a stale part beside it.
        let truncated = dir.join(&first.hashes[0]);
        File::options()
            .write(true)
            .open(&truncated)
            .unwrap()
            .set_len(chosen[0].nbytes / 2)
            .unwrap();
        fs::write(dir.join(".x.part"), b"stale").unwrap();
        let third = seed(&gguf, &dir, &set(&[3], true)).unwrap();
        assert_eq!(third.written, 1);
        assert_eq!(fs::metadata(&truncated).unwrap().len(), chosen[0].nbytes);
        assert_eq!(
            fs::read(&truncated).unwrap(),
            tensor_bytes(&gguf, chosen[0])
        );
        assert_eq!(
            dir_names(&dir),
            HashSet::from([
                first.hashes[0].clone(),
                first.hashes[1].clone(),
                "seeded.json".to_owned(),
                ".x.part".to_owned(),
            ])
        );
    }

    #[test]
    fn prune_deletes_only_indexed_files_not_kept() {
        let root = tempfile::tempdir().unwrap();
        let gguf = root.path().join("model.gguf");
        seed_model(&gguf);
        let dir = root.path().join("rpc-cache").join("rpc");
        let hashes = seed(&gguf, &dir, &set(&[3], true)).unwrap().hashes;
        assert_eq!(hashes.len(), 2);
        fs::write(dir.join("0123456789abcdef"), b"engine").unwrap();
        fs::write(dir.join(".stale.part"), b"stale").unwrap();

        assert_eq!(prune(&dir, &HashSet::from([hashes[0].clone()])).unwrap(), 2);
        assert_eq!(
            dir_names(&dir),
            HashSet::from([
                hashes[0].clone(),
                "0123456789abcdef".to_owned(),
                "seeded.json".to_owned(),
            ])
        );
        assert_eq!(index(&dir), [hashes[0].clone()]);

        assert_eq!(
            prune(&root.path().join("missing"), &HashSet::new()).unwrap(),
            0
        );
    }

    #[test]
    fn gguf_without_tensor_leaves_no_gap() {
        let root = tempfile::tempdir().unwrap();
        let (src, dst) = (root.path().join("src.gguf"), root.path().join("dst.gguf"));
        seed_model(&src);
        gguf_without_tensor(&src, &dst, "blk.3.attn_norm.weight").unwrap();
        let (from, to) = (
            read_tensor_table(&src).unwrap(),
            read_tensor_table(&dst).unwrap(),
        );
        assert_eq!(
            names(to.iter().collect()),
            ["blk.3.attn_q.weight", "output.weight"]
        );
        // The same bytes, the last tensor ending the file, each tensor right after the one before.
        let (src_bytes, dst_bytes) = (fs::read(&src).unwrap(), fs::read(&dst).unwrap());
        for (a, b) in [(&from[0], &to[0]), (&from[2], &to[1])] {
            let range = |t: &TensorInfo| t.offset as usize..(t.offset + t.nbytes) as usize;
            assert!(src_bytes[range(a)] == dst_bytes[range(b)], "{}", a.name);
        }
        assert_eq!(
            to[1].offset,
            (to[0].offset + to[0].nbytes).next_multiple_of(32)
        );
        assert_eq!(dst_bytes.len() as u64, to[1].offset + to[1].nbytes);
        assert!(gguf_without_tensor(&src, &dst, "no.such.tensor").is_err());
    }

    /// Review Focus 5.
    #[test]
    fn a_set_without_the_output_prunes_its_seeded_file() {
        let root = tempfile::tempdir().unwrap();
        let gguf = root.path().join("model.gguf");
        seed_model(&gguf);
        let dir = root.path().join("rpc-cache").join("rpc");
        let old = seed(&gguf, &dir, &set(&[3], true)).unwrap().hashes;
        assert_eq!(old.len(), 2);
        let new = seed(&gguf, &dir, &set(&[3], false)).unwrap().hashes;
        assert_eq!(new, old[..1]);

        // Another loom's keep set still protects it.
        assert_eq!(prune(&dir, &old.iter().cloned().collect()).unwrap(), 0);
        assert!(dir.join(&old[1]).exists());

        assert_eq!(prune(&dir, &new.iter().cloned().collect()).unwrap(), 1);
        assert_eq!(index(&dir), [new[0].clone()]);
        assert!(!dir.join(&old[1]).exists(), "the output tensor's file");
    }

    #[test]
    fn remove_engine_files_keeps_indexed_and_part_files() {
        let root = tempfile::tempdir().unwrap();
        let cache_root = root.path().join("rpc-cache");
        let dir = cache_root.join(CACHE_SUBDIR);
        fs::create_dir_all(&dir).unwrap();
        let hashes = ["aaaaaaaaaaaaaaaa".to_owned(), "bbbbbbbbbbbbbbbb".to_owned()];
        for hash in &hashes {
            fs::write(dir.join(hash), b"seeded").unwrap();
        }
        write_index(&dir, &hashes.iter().cloned().collect()).unwrap();
        fs::write(dir.join("0123456789abcdef"), b"engine").unwrap();
        fs::write(dir.join(".inflight.part"), b"part").unwrap();
        fs::write(dir.join(".hidden"), b"dot").unwrap();
        fs::write(dir.join("notes.txt"), b"other").unwrap();
        fs::create_dir_all(cache_root.join("old").join("deep")).unwrap();
        fs::write(cache_root.join("old").join("deep").join("t"), b"1234567").unwrap();
        fs::write(cache_root.join("stray"), b"12").unwrap();

        // 6 (engine upload) + 7 (old/deep/t) + 2 (stray).
        assert_eq!(remove_engine_files(&cache_root).unwrap(), 15);
        assert_eq!(
            dir_names(&dir),
            HashSet::from([
                hashes[0].clone(),
                hashes[1].clone(),
                "seeded.json".to_owned(),
                ".inflight.part".to_owned(),
                ".hidden".to_owned(),
                "notes.txt".to_owned(),
            ])
        );
        assert_eq!(dir_names(&cache_root), HashSet::from(["rpc".to_owned()]));

        // Without an index every hash name is the engine's.
        let bare = root.path().join("bare");
        fs::create_dir_all(bare.join(CACHE_SUBDIR)).unwrap();
        fs::write(bare.join(CACHE_SUBDIR).join("fedcba9876543210"), b"abc").unwrap();
        assert_eq!(remove_engine_files(&bare).unwrap(), 3);
        assert!(dir_names(&bare.join(CACHE_SUBDIR)).is_empty());

        assert_eq!(
            remove_engine_files(&root.path().join("missing")).unwrap(),
            0
        );
    }
}
