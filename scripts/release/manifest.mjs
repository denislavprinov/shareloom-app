// @ts-check
// latest.json for the updater and the website, built from a release's assets. Every URL comes from the tag (never a
// draft's `untagged-…` URL), every platform needs all its assets and its `build-info-<platform>.json` (the build job's
// last upload, so the only proof the job finished), and every updater signature must come from the key the installed
// apps trust (`plugins.updater.pubkey`). `key-check` runs that last check alone in the build jobs.
import { Buffer } from 'node:buffer'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { changelogSection } from './version.mjs'

/** @typedef {'macos' | 'windows' | 'linux'} Platform */
/** @typedef {{ name: string, size: number }} Asset */
/** @typedef {{ platform: Platform, signed: boolean }} BuildInfo */
/** @typedef {{ url: string, signature: string }} UpdaterEntry */
/** @typedef {{ name: string, url: string, size: number, signed: boolean }} Download */
/**
 * @typedef {{
 *   version: string, notes: string, pub_date: string,
 *   platforms: Record<string, UpdaterEntry>, downloads: Record<string, Download>,
 * }} LatestJson
 */

/** Matched with `endsWith`, which keeps `.app.tar.gz` off `.app.tar.gz.sig` and `.deb` off `.deb.sig`. */
const SUFFIXES = /** @type {const} */ ([
  { platform: 'macos', label: 'macOS', suffixes: ['.dmg', '.app.tar.gz', '.app.tar.gz.sig'] },
  { platform: 'windows', label: 'Windows', suffixes: ['-setup.exe', '-setup.exe.sig'] },
  { platform: 'linux', label: 'Linux', suffixes: ['.AppImage', '.AppImage.sig', '.deb', '.deb.sig'] },
])
const NOT_MINISIGN = 'Not a minisign public key or signature.'

/**
 * The minisign key number of a public key or a signature, as minisign prints it.
 * @param {string} base64Text a `.pub` file's or a `.sig` file's content (both are base64 of the minisign text)
 * @returns {string} 16 uppercase hex characters
 */
export function keyId(base64Text) {
  if (typeof base64Text !== 'string') throw new Error(NOT_MINISIGN)
  const lines = Buffer.from(base64Text.trim(), 'base64').toString('utf8').split(/\r?\n/)
  if (!lines[0].startsWith('untrusted comment:') || !lines[1]) throw new Error(NOT_MINISIGN)
  const key = Buffer.from(lines[1].trim(), 'base64')
  if (key.length < 10) throw new Error(NOT_MINISIGN)
  // Bytes 0..2 are the algorithm, 2..10 the key number as a little-endian u64.
  return Buffer.from(key.subarray(2, 10)).reverse().toString('hex').toUpperCase()
}

/**
 * @param {string} repo `owner/name`
 * @param {string} tag
 * @param {string} name
 */
export function releaseDownloadUrl(repo, tag, name) {
  return `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`
}

/** @param {string} sigId @param {string} pubkeyId */
const keyMismatch = (sigId, pubkeyId) =>
  `Updater signature key ${sigId} does not match the public key in tauri.conf.json (${pubkeyId}).`

/**
 * @param {{
 *   version: string, tag: string, repo: string, notes: string, pubDate: string, assets: Asset[],
 *   sigs: Record<string, string>, buildInfo: BuildInfo[], pubkey: string,
 * }} input `sigs` maps each `.sig` asset's name to its content
 * @returns {LatestJson}
 */
export function makeLatestJson({ version, tag, repo, notes, pubDate, assets, sigs, buildInfo, pubkey }) {
  /** @type {Map<string, Asset>} */
  const bySuffix = new Map()
  const missing = []
  const ambiguous = []
  for (const { label, suffixes } of SUFFIXES) {
    for (const suffix of suffixes) {
      const matches = assets.filter((asset) => asset.name.endsWith(suffix))
      if (matches.length === 0) missing.push(`${label} ${suffix}`)
      else if (matches.length > 1) ambiguous.push(`${label} ${suffix}`)
      else bySuffix.set(suffix, matches[0])
    }
  }
  if (missing.length > 0) throw new Error(`Missing release assets: ${missing.join(', ')}`)
  if (ambiguous.length > 0) throw new Error(`Ambiguous release assets: ${ambiguous.join(', ')}`)

  const noBuildInfo = SUFFIXES.map(({ platform }) => platform).filter((p) => !buildInfo.some((b) => b.platform === p))
  if (noBuildInfo.length > 0) throw new Error(`Missing build info: ${noBuildInfo.join(', ')}.`)

  /** @param {string} suffix */
  const asset = (suffix) => /** @type {Asset} */ (bySuffix.get(suffix))
  const pubkeyId = keyId(pubkey)
  /** @type {Map<string, string>} */
  const signatures = new Map()
  for (const suffix of bySuffix.keys()) {
    if (!suffix.endsWith('.sig')) continue
    const { name } = asset(suffix)
    const signature = sigs[name]
    if (signature === undefined) throw new Error(`Missing signature content: ${name}`)
    const sigId = keyId(signature)
    if (sigId !== pubkeyId) throw new Error(keyMismatch(sigId, pubkeyId))
    signatures.set(suffix, signature)
  }

  /** @param {string} suffix */
  const url = (suffix) => releaseDownloadUrl(repo, tag, asset(suffix).name)
  /** @param {string} suffix @returns {UpdaterEntry} */
  const updater = (suffix) => ({ url: url(suffix), signature: /** @type {string} */ (signatures.get(`${suffix}.sig`)) })
  /** @param {string} suffix @param {boolean} signed @returns {Download} */
  const download = (suffix, signed) => ({ name: asset(suffix).name, url: url(suffix), size: asset(suffix).size, signed })
  /** @param {Platform} platform */
  const signed = (platform) => buildInfo.find((b) => b.platform === platform)?.signed === true

  const mac = updater('.app.tar.gz')
  const windows = updater('-setup.exe')
  const appImage = updater('.AppImage')
  return {
    version,
    notes,
    pub_date: pubDate,
    // The updater looks up `{os}-{arch}-{installer}` first, then `{os}-{arch}`.
    platforms: {
      'darwin-aarch64': mac,
      'darwin-aarch64-app': { ...mac },
      'windows-x86_64': windows,
      'windows-x86_64-nsis': { ...windows },
      'linux-x86_64': appImage,
      'linux-x86_64-appimage': { ...appImage },
      'linux-x86_64-deb': updater('.deb'),
    },
    // Linux opens unsigned files without a warning, so its downloads are always `signed`.
    downloads: {
      'macos-arm64': download('.dmg', signed('macos')),
      'windows-x64': download('-setup.exe', signed('windows')),
      'linux-x64-appimage': download('.AppImage', true),
      'linux-x64-deb': download('.deb', true),
    },
  }
}

/**
 * HEADs every URL in `latest` once (following redirects).
 * @param {Pick<LatestJson, 'platforms' | 'downloads'>} latest
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string[]>} the URLs that didn't end in a 200, in first-seen order
 */
export async function checkUrls(latest, fetchImpl = fetch) {
  const urls = [...new Set([...Object.values(latest.platforms), ...Object.values(latest.downloads)].map((e) => e.url))]
  const ok = await Promise.all(
    urls.map(async (url) => {
      try {
        return (await fetchImpl(url, { method: 'HEAD', redirect: 'follow' })).status === 200
      } catch {
        return false
      }
    }),
  )
  return urls.filter((_, i) => !ok[i])
}

const USAGE = [
  'Usage: node scripts/release/manifest.mjs key-check --pubkey-from src-tauri/tauri.conf.json --sig <file>',
  '       node scripts/release/manifest.mjs make --repo R --tag T --assets assets.json --sig-dir D --build-info-dir D',
  '         --changelog CHANGELOG.md --conf src-tauri/tauri.conf.json --out latest.json',
  '       node scripts/release/manifest.mjs check-urls latest.json',
].join('\n')
const URL_ATTEMPTS = 5
const URL_RETRY_MS = 10_000

/** @param {string} path */
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
/** @param {string} confPath @returns {unknown} */
const pubkeyIn = (confPath) => readJson(confPath).plugins?.updater?.pubkey
/**
 * @param {string} dir
 * @param {(name: string) => boolean} keep
 */
const files = (dir, keep) => readdirSync(dir).filter(keep).sort()

/** @param {string} confPath @param {string} sigPath */
function keyCheck(confPath, sigPath) {
  let pubkeyId
  try {
    pubkeyId = keyId(/** @type {string} */ (pubkeyIn(confPath)))
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, '')
    throw new Error(`${confPath} plugins.updater.pubkey: ${reason}. Set the real updater public key (docs/releasing.md).`)
  }
  const sigId = keyId(readFileSync(sigPath, 'utf8'))
  if (sigId !== pubkeyId) throw new Error(keyMismatch(sigId, pubkeyId))
  console.log(`Updater signature key ${sigId} matches ${confPath}.`)
}

/** @param {Record<string, string>} o */
function make(o) {
  const version = o.tag.replace(/^v/, '')
  const notes = changelogSection(readFileSync(o.changelog, 'utf8'), version)
  if (notes === null) throw new Error(`CHANGELOG.md has no "## ${version}" section.`)
  const latest = makeLatestJson({
    version,
    tag: o.tag,
    repo: o.repo,
    notes,
    pubDate: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    assets: readJson(o.assets).map((/** @type {Asset} */ { name, size }) => ({ name, size })),
    sigs: Object.fromEntries(
      files(o['sig-dir'], (n) => n.endsWith('.sig')).map((n) => [n, readFileSync(join(o['sig-dir'], n), 'utf8').trim()]),
    ),
    buildInfo: files(o['build-info-dir'], (n) => /^build-info-.+\.json$/.test(n)).map((n) =>
      readJson(join(o['build-info-dir'], n)),
    ),
    pubkey: /** @type {string} */ (pubkeyIn(o.conf)),
  })
  writeFileSync(o.out, `${JSON.stringify(latest, null, 2)}\n`)
  console.log(`Wrote ${o.out} for ${o.tag}.`)
}

/** @param {string} path */
async function checkUrlsWithRetries(path) {
  const latest = readJson(path)
  for (let attempt = 1; ; attempt++) {
    const failed = await checkUrls(latest)
    if (failed.length === 0) return console.log(`Every URL in ${path} answers 200.`)
    console.error(`Attempt ${attempt}/${URL_ATTEMPTS}: no 200 from ${failed.join(', ')}`)
    if (attempt === URL_ATTEMPTS) throw new Error(`${failed.length} URL(s) in ${path} never answered 200.`)
    await sleep(URL_RETRY_MS)
  }
}

const MAKE_OPTIONS = ['repo', 'tag', 'assets', 'sig-dir', 'build-info-dir', 'changelog', 'conf', 'out']

/** @param {string[]} argv */
async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: Object.fromEntries(['pubkey-from', 'sig', ...MAKE_OPTIONS].map((name) => [name, { type: 'string' }])),
    allowPositionals: true,
  })
  const o = /** @type {Record<string, string>} */ (values)
  const [command, ...rest] = positionals
  if (command === 'key-check' && rest.length === 0 && o['pubkey-from'] && o.sig) return keyCheck(o['pubkey-from'], o.sig)
  if (command === 'make' && rest.length === 0 && MAKE_OPTIONS.every((name) => o[name])) return make(o)
  if (command === 'check-urls' && rest.length === 1) return checkUrlsWithRetries(rest[0])
  throw new Error(USAGE)
}

// argv[1] is undefined under `node -e` and in the REPL, where pathToFileURL would throw.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
