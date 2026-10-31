// @ts-check
// One app version: package.json holds it, src-tauri/tauri.conf.json reads it ("../package.json") and `bump` keeps
// src-tauri/Cargo.toml equal. `check --tag vX.Y.Z` fails a release whose tag, versions or CHANGELOG disagree.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
// Anchored at the line start: `rust-version = "1.99"` in [package] must not match.
const CARGO_VERSION = /^(version\s*=\s*")([^"]*)"/m
const TAURI_FROM_PACKAGE = '../package.json'

/**
 * @param {{ tag: string, packageVersion: string, cargoVersion: string, tauriVersion: string, changelog: string }} input
 * @returns {string[]} the error messages, empty when everything agrees
 */
export function checkVersion({ tag, packageVersion, cargoVersion, tauriVersion, changelog }) {
  const errors = []
  const tagged = TAG.exec(tag)
  if (!tagged) errors.push(`Tag ${tag} must look like v1.2.3 or v1.2.3-rc.1.`)
  else if (tagged[1] !== packageVersion) errors.push(`Tag ${tag} does not match package.json ${packageVersion}.`)
  if (cargoVersion !== packageVersion) errors.push(`src-tauri/Cargo.toml has ${cargoVersion}, expected ${packageVersion}.`)
  if (tauriVersion !== packageVersion && tauriVersion !== TAURI_FROM_PACKAGE) {
    errors.push(`src-tauri/tauri.conf.json has ${tauriVersion}, expected ${packageVersion} or "${TAURI_FROM_PACKAGE}".`)
  }
  if (changelogSection(changelog, packageVersion) === null) errors.push(`CHANGELOG.md has no "## ${packageVersion}" section.`)
  return errors
}

/**
 * The body of the `## <version>` section, up to the next `## ` heading, trimmed.
 * @param {string} changelog
 * @param {string} version
 * @returns {string | null} `''` for an empty body, `null` when the heading is absent
 */
export function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/)
  const heading = new RegExp(`^## ${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)`)
  const start = lines.findIndex((line) => heading.test(line))
  if (start < 0) return null
  const next = lines.findIndex((line, i) => i > start && line.startsWith('## '))
  return lines.slice(start + 1, next < 0 ? undefined : next).join('\n').trim()
}

/** @param {string} version */
export function isPrerelease(version) {
  return version.split('+')[0].includes('-')
}

/**
 * Only a stable version's latest.json is committed to the releases repo; pre-releases never reach installed apps.
 * @param {string} version
 */
export function shouldCommitManifest(version) {
  return !isPrerelease(version)
}

/**
 * The `[package]` table's body: from the end of its header line to the next line starting with `[`.
 * @param {string} cargoToml
 * @returns {{ start: number, end: number } | null}
 */
function packageTable(cargoToml) {
  const header = /^\[package\]/m.exec(cargoToml)
  if (!header) return null
  const lineEnd = cargoToml.indexOf('\n', header.index)
  if (lineEnd < 0) return { start: cargoToml.length, end: cargoToml.length }
  const next = /^\[/m.exec(cargoToml.slice(lineEnd + 1))
  return { start: lineEnd, end: next ? lineEnd + 1 + next.index : cargoToml.length }
}

/**
 * @param {string} cargoToml
 * @returns {string | null} the `[package]` version
 */
function cargoVersionOf(cargoToml) {
  const table = packageTable(cargoToml)
  return table ? (CARGO_VERSION.exec(cargoToml.slice(table.start, table.end))?.[2] ?? null) : null
}

/**
 * Rewrites the first `version = "…"` line of the `[package]` table; nothing else.
 * @param {string} cargoToml
 * @param {string} version
 */
export function setCargoVersion(cargoToml, version) {
  const table = packageTable(cargoToml)
  const body = table ? cargoToml.slice(table.start, table.end) : ''
  if (!table || !CARGO_VERSION.test(body)) throw new Error('Cargo.toml has no [package] version line.')
  const rewritten = body.replace(CARGO_VERSION, (_, prefix) => `${prefix}${version}"`)
  return cargoToml.slice(0, table.start) + rewritten + cargoToml.slice(table.end)
}

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const USAGE = 'Usage: node scripts/release/version.mjs check --tag vX.Y.Z | bump X.Y.Z'

/** @param {string} path */
const read = (path) => readFileSync(join(repo, path), 'utf8')

/** @param {string} tag */
function check(tag) {
  const errors = checkVersion({
    tag,
    packageVersion: JSON.parse(read('package.json')).version,
    cargoVersion: cargoVersionOf(read('src-tauri/Cargo.toml')) ?? 'no [package] version',
    tauriVersion: JSON.parse(read('src-tauri/tauri.conf.json')).version ?? 'no version',
    changelog: existsSync(join(repo, 'CHANGELOG.md')) ? read('CHANGELOG.md') : '',
  })
  for (const error of errors) console.error(error)
  if (errors.length > 0) process.exit(1)
  console.log(`${tag}: package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json and CHANGELOG.md agree.`)
}

/**
 * @param {string} command
 * @param {string[]} args
 */
function run(command, args) {
  const result = spawnSync(command, args, { cwd: repo, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.status !== 0) {
    console.error(`${command} ${args.join(' ')} failed${result.error ? `: ${result.error.message}` : ''}.`)
    process.exit(result.status || 1)
  }
}

/** @param {string | undefined} version */
function bump(version) {
  if (!version || !VERSION.test(version)) {
    console.error(`${version ?? 'The version'} must look like 1.2.3 or 1.2.3-rc.1.`)
    process.exit(1)
  }
  run('npm', ['version', version, '--no-git-tag-version'])
  const cargoPath = join(repo, 'src-tauri', 'Cargo.toml')
  writeFileSync(cargoPath, setCargoVersion(readFileSync(cargoPath, 'utf8'), version))
  run('cargo', ['update', '--workspace', '--manifest-path', 'src-tauri/Cargo.toml'])
  console.log(`Bumped to ${version}. Now add a "## ${version}" section to CHANGELOG.md.`)
}

/** @param {string[]} argv */
function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: { tag: { type: 'string' } }, allowPositionals: true })
  const [command, ...rest] = positionals
  if (command === 'check' && values.tag && rest.length === 0) return check(values.tag)
  if (command === 'bump' && values.tag === undefined && rest.length === 1) return bump(rest[0])
  console.error(USAGE)
  process.exit(1)
}

// argv[1] is undefined under `node -e` and in the REPL, where pathToFileURL would throw.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
