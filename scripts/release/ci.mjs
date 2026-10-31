// @ts-check
// The release workflow's decisions, kept out of YAML so they can be tested. `flags` turns the secrets the workflow
// has into job outputs (a tag build without the updater key or RELEASES_TOKEN stops here), `env` writes the build-time
// keys from the repository variables (`.env.example` decides which are required), and `config` prints the Tauri
// config patch for one platform (the updater endpoint, updater artifacts only with a key, ad-hoc signing on an unsigned
// macOS build, the Azure Artifact Signing command on a signed Windows build). Every failure is printed as a GitHub
// `::error::` annotation.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

/** @typedef {'macos' | 'windows' | 'linux'} Platform */
/** @typedef {{ endpoint: string, account: string, profile: string }} WinSign */

const PLATFORMS = ['macos', 'windows', 'linux']
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
// `.env.example`: a live line (`KEY=` is required, `KEY=value` a default) and a commented-out, optional one.
const LIVE = /^([A-Z][A-Z0-9_]*)=(.*)$/
const OPTIONAL = /^#\s*([A-Z][A-Z0-9_]*)=/

/**
 * The updater endpoint for a releases repo's `latest.json`.
 * @param {string} repo `owner/name`
 */
export function manifestUrl(repo) {
  if (typeof repo !== 'string' || !REPO.test(repo)) throw new Error(`RELEASES_REPO must look like owner/name, not "${repo}".`)
  return `https://raw.githubusercontent.com/${repo}/main/latest.json`
}

/**
 * The `prepare` job's outputs, as `GITHUB_OUTPUT` lines.
 * @param {Record<string, string | undefined>} env `IS_TAG`, `HAS_UPDATER_KEY`, `HAS_RELEASES_TOKEN`, `HAS_MAC`, `HAS_WIN`
 *   (each `'true'` or anything else) and `RELEASES_REPO`
 * @returns {{ lines: string[], error: string | null }}
 */
export function flags(env) {
  /** @param {string} key */
  const on = (key) => env[key] === 'true'
  const repo = env.RELEASES_REPO ?? ''
  manifestUrl(repo)
  const [owner, name] = repo.split('/')
  const lines = [
    `updater_key=${on('HAS_UPDATER_KEY')}`,
    `mac_signed=${on('HAS_MAC')}`,
    `win_signed=${on('HAS_WIN')}`,
    `releases_owner=${owner}`,
    `releases_name=${name}`,
  ]
  let error = null
  if (on('IS_TAG') && !on('HAS_UPDATER_KEY')) {
    error = 'Tag releases need the TAURI_SIGNING_PRIVATE_KEY secret. See docs/releasing.md.'
  } else if (on('IS_TAG') && !on('HAS_RELEASES_TOKEN')) {
    error = 'Tag releases need the RELEASES_TOKEN secret. See docs/releasing.md.'
  }
  return { lines, error }
}

/**
 * The build-time env file from `.env.example` and the repository variables.
 * @param {string} exampleText `.env.example`
 * @param {Record<string, string>} vars
 * @returns {{ text: string, missing: string[] }} `KEY=value` lines in `.env.example` order, and the required keys
 *   that have no value
 */
export function envFile(exampleText, vars) {
  const lines = []
  const missing = []
  for (const line of exampleText.split(/\r?\n/)) {
    const live = LIVE.exec(line)
    const key = live?.[1] ?? OPTIONAL.exec(line)?.[1]
    if (!key) continue
    const value = vars[key] || (live ? live[2] : '')
    // A line break would add lines of its own to $GITHUB_ENV.
    if (/[\r\n]/.test(value)) throw new Error(`${key} must be a single line.`)
    if (value) lines.push(`${key}=${value}\n`)
    else if (live) missing.push(key)
  }
  return { text: lines.join(''), missing }
}

/**
 * A JSON merge patch for `src-tauri/tauri.conf.json` (`tauri build --config`).
 * @param {{ platform: Platform, releasesRepo: string, updaterKey: boolean, macSigned: boolean, winSign: WinSign | null }} input
 *   `winSign` is the Azure Artifact Signing endpoint, account and certificate profile of a signed Windows build, else
 *   `null`
 */
export function ciConfig({ platform, releasesRepo, updaterKey, macSigned, winSign }) {
  if (!PLATFORMS.includes(platform)) throw new Error(`The platform must be one of ${PLATFORMS.join(', ')}, not "${platform}".`)
  /**
   * @type {{
   *   createUpdaterArtifacts: boolean,
   *   macOS?: { signingIdentity: string, hardenedRuntime: boolean },
   *   windows?: { signCommand: string },
   * }}
   */
  const bundle = { createUpdaterArtifacts: updaterKey }
  // Ad-hoc: Apple Silicon runs no unsigned code. Without a Team ID, the hardened runtime's library validation would
  // refuse the engine's dylibs.
  if (platform === 'macos' && !macSigned) bundle.macOS = { signingIdentity: '-', hardenedRuntime: false }
  // Tauri runs it on each file it signs, with %1 replaced by the file's path; the CLI reads AZURE_CLIENT_ID,
  // AZURE_CLIENT_SECRET and AZURE_TENANT_ID from the environment. Without it, Tauri signs nothing.
  if (platform === 'windows' && winSign) {
    bundle.windows = {
      signCommand: `artifact-signing-cli -e ${winSign.endpoint} -a ${winSign.account} -c ${winSign.profile} -d Shareloom %1`,
    }
  }
  return { bundle, plugins: { updater: { endpoints: [manifestUrl(releasesRepo)] } } }
}

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const USAGE = [
  'Usage: node scripts/release/ci.mjs flags',
  '       VARS_JSON=<json> node scripts/release/ci.mjs env',
  '       node scripts/release/ci.mjs config --platform macos|windows|linux > src-tauri/tauri.ci.conf.json',
].join('\n')

function printFlags() {
  const { lines, error } = flags(process.env)
  if (error) throw new Error(error)
  process.stdout.write(`${lines.join('\n')}\n`)
}

function writeEnv() {
  const parsed = JSON.parse(process.env.VARS_JSON || '{}')
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('VARS_JSON must be a JSON object.')
  /** @type {Record<string, string>} */
  const vars = Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string'))
  const { text, missing } = envFile(readFileSync(join(repo, '.env.example'), 'utf8'), vars)
  if (missing.length > 0) {
    throw new Error(
      `Missing repository variables: ${missing.join(', ')}. Add them in Settings › Secrets and variables › Actions › Variables.`,
    )
  }
  writeFileSync(join(repo, '.env.production.local'), text)
  // The SHARELOOM_* keys reach src-tauri/build.rs only through the environment.
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, text)
  const keys = text.split('\n').filter(Boolean).map((line) => line.slice(0, line.indexOf('=')))
  console.log(`Wrote .env.production.local${process.env.GITHUB_ENV ? ' and $GITHUB_ENV' : ''}: ${keys.join(', ')}.`)
}

/** @param {string | undefined} platform */
function printConfig(platform) {
  const config = ciConfig({
    platform: /** @type {Platform} */ (platform),
    releasesRepo: process.env.RELEASES_REPO ?? '',
    updaterKey: process.env.UPDATER_KEY === 'true',
    macSigned: process.env.MAC_SIGNED === 'true',
    // The AZURE_SIGNING_* variables reach every build; only a signed Windows build uses them.
    winSign:
      process.env.WIN_SIGNED === 'true'
        ? {
            endpoint: process.env.AZURE_SIGNING_ENDPOINT ?? '',
            account: process.env.AZURE_SIGNING_ACCOUNT ?? '',
            profile: process.env.AZURE_SIGNING_PROFILE ?? '',
          }
        : null,
  })
  process.stdout.write(`${JSON.stringify(config, null, 2)}\n`)
}

/** @param {string[]} argv */
function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: { platform: { type: 'string' } }, allowPositionals: true })
  const [command, ...rest] = positionals
  if (rest.length === 0 && command === 'flags' && values.platform === undefined) return printFlags()
  if (rest.length === 0 && command === 'env' && values.platform === undefined) return writeEnv()
  if (rest.length === 0 && command === 'config' && values.platform) return printConfig(values.platform)
  throw new Error(USAGE)
}

// argv[1] is undefined under `node -e` and in the REPL, where pathToFileURL would throw.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
