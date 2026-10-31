// Fetches the pinned llama.cpp engine for one target into src-tauri/binaries/.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const outDir = join(repo, 'src-tauri', 'binaries');
const cacheDir = join(repo, '.cache', 'sidecars');

export function selectKept(names, keep) {
  const res = keep.map((k) => new RegExp(k));
  return names.filter((name) => res.some((re) => re.test(name)));
}

export function sidecarName(base, triple) {
  const short = base === 'ggml-rpc-server' ? 'rpc-server' : base;
  return `shareloom-${short}-${triple}${triple.includes('windows') ? '.exe' : ''}`;
}

async function sha256Of(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifySha256(file, expected) {
  const actual = await sha256Of(file);
  if (actual !== expected) throw new Error(`sha256 mismatch: ${file} (expected ${expected}, got ${actual})`);
}

function emptyDir(dir) {
  for (const name of readdirSync(dir)) if (name !== '.gitkeep') rmSync(join(dir, name), { recursive: true, force: true });
}

// Compares the outputs' digests with the lock (missing and extra files fail too). On a mismatch it empties `dir`
// first, so no bytes the lock didn't approve stay where `tauri build` would bundle them.
export function verifyDigests(dir, want, digests) {
  const names = [...new Set([...Object.keys(want), ...Object.keys(digests)])].sort();
  const bad = names.find((name) => want[name] !== digests[name]);
  if (bad) {
    emptyDir(dir);
    throw new Error(`sha256 mismatch: ${bad}`);
  }
  return names.length;
}

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status}): ${url}`);
  mkdirSync(dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(`${dest}.part`));
  renameSync(`${dest}.part`, dest);
}

async function cached(name, url, sha256, noCache) {
  const dest = join(cacheDir, name);
  if (!noCache && existsSync(dest) && (!sha256 || (await sha256Of(dest)) === sha256)) return dest;
  await download(url, dest);
  if (sha256) await verifySha256(dest, sha256);
  return dest;
}

function untar(archive, into) {
  const zip = archive.endsWith('.zip');
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : zip && process.platform === 'linux' ? 'bsdtar' : 'tar';
  const r = spawnSync(tar, ['-xf', archive, '-C', into], { stdio: 'inherit' });
  if (r.error || r.status !== 0) throw new Error(`${tar} -xf failed for ${archive}${zip ? ' (zip needs bsdtar: libarchive-tools on Linux)' : ''}`);
}

// The archive root: `llama-b11669/` in the tarballs, the top of the flat Windows zip.
function archiveRoot(dir) {
  const entries = readdirSync(dir);
  return entries.length === 1 && statSync(join(dir, entries[0])).isDirectory() ? join(dir, entries[0]) : dir;
}

// One output per file: the SONAME (`libX.so.0`) when a chain has one, else the only name.
function onePerFile(root, names) {
  const groups = new Map();
  for (const name of names) {
    const target = realpathSync(join(root, name));
    groups.set(target, [...(groups.get(target) ?? []), name]);
  }
  return [...groups.values()].map((g) => g.find((n) => /\.so\.\d+$/.test(n)) ?? g.sort((a, b) => a.length - b.length)[0]);
}

async function main() {
  const { values } = parseArgs({ options: {
    target: { type: 'string' }, variant: { type: 'string', default: 'base' },
    record: { type: 'boolean', default: false }, 'no-cache': { type: 'boolean', default: false },
  } });
  const lock = JSON.parse(readFileSync(join(here, 'sidecars.lock.json'), 'utf8'));
  const triple = values.target;
  if (!triple) throw new Error('usage: npm run sidecars -- --target <rust-triple> [--variant base|ci] [--record] [--no-cache]');
  if (!['base', 'ci'].includes(values.variant)) throw new Error(`unknown variant: ${values.variant}`);
  const entry = lock[values.variant][triple];
  if (!entry) throw new Error(`no ${values.variant} engine for ${triple}`);
  const key = values.variant === 'ci' ? `${triple}/ci` : triple;
  const noCache = values['no-cache'];

  const archive = await cached(entry.asset, `https://github.com/ggml-org/llama.cpp/releases/download/${lock.build}/${entry.asset}`, entry.sha256, noCache);
  const tmp = mkdtempSync(join(tmpdir(), 'sidecars-'));
  try {
    untar(archive, tmp);
    const root = archiveRoot(tmp);
    const exe = triple.includes('windows') ? '.exe' : '';
    const out = new Map(); // output name -> source path
    for (const base of ['llama-server', 'ggml-rpc-server']) out.set(sidecarName(base, triple), join(root, base + exe));
    const kept = selectKept(readdirSync(root), lock.keep);
    const libs = triple.includes('apple') ? lock.macLibs : onePerFile(root, kept.filter((n) => !n.startsWith('LICENSE')));
    for (const name of libs) out.set(`lib/${name}`, join(root, name));
    const license = existsSync(join(root, 'LICENSE')) ? join(root, 'LICENSE')
      : await cached(`LICENSE-${lock.build}`, `https://raw.githubusercontent.com/ggml-org/llama.cpp/${lock.build}/LICENSE`, null, noCache);
    out.set('LICENSE-llama.cpp', license);
    if (kept.includes('LICENSE-LLVM-OpenMP')) out.set('LICENSE-LLVM-OpenMP', join(root, 'LICENSE-LLVM-OpenMP'));

    mkdirSync(outDir, { recursive: true });
    emptyDir(outDir);
    mkdirSync(join(outDir, 'lib'), { recursive: true });
    for (const [name, src] of out) {
      if (!existsSync(src)) throw new Error(`missing in ${entry.asset}: ${name} (${src})`);
      copyFileSync(src, join(outDir, name)); // follows symlinks
      if (!name.includes('/') && name.startsWith('shareloom-')) chmodSync(join(outDir, name), 0o755);
    }

    const digests = {};
    for (const name of [...out.keys()].sort()) digests[name] = await sha256Of(join(outDir, name));
    if (values.record) {
      console.log(JSON.stringify({ [key]: digests }, null, 2));
    } else {
      const want = lock.files[key];
      if (!want) throw new Error(`no files recorded for ${key}: run with --record`);
      console.log(`verified ${verifyDigests(outDir, want, digests)} files`);
    }
    writeFileSync(join(outDir, 'ENGINE'), `${lock.build} ${entry.backend}\n`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
