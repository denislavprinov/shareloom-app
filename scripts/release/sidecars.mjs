// @ts-check
// The release build's engine checks. `check --target T` fails before the build when a `bundle.externalBin` sidecar
// for T is missing from src-tauri/binaries/. `smoke --dir D [--lib L]` runs the built `shareloom-llama-server
// --version` the way the app does (cwd and library path at the engine libraries) and expects the pinned llama.cpp
// build number in what it prints (llama-server prints its version on stderr).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const SMOKE_TIMEOUT_MS = 20_000

/**
 * The sidecar files `tauri build --target <triple>` needs, relative to the repo root.
 * @param {{ bundle?: { externalBin?: string[] } }} tauriConf `src-tauri/tauri.conf.json`
 * @param {string} triple a Rust target triple
 * @returns {string[]}
 */
export function expectedSidecars(tauriConf, triple) {
  const exe = triple.includes('windows') ? '.exe' : ''
  return (tauriConf.bundle?.externalBin ?? []).map((entry) => `src-tauri/${entry}-${triple}${exe}`)
}

/**
 * Whether a `--version` text names the pinned build: the number as a whole word (`11669` for `b11669`).
 * @param {string} output
 * @param {string} build the lock's `"build"`, e.g. `b11669`
 */
export function smokeOutputOk(output, build) {
  const number = /^b?(\d+)$/.exec(build)?.[1]
  if (!number) throw new Error(`The engine build must look like b11669, not "${build}".`)
  return new RegExp(`\\b${number}\\b`).test(output)
}

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const USAGE = [
  'Usage: node scripts/release/sidecars.mjs check --target <triple>',
  '       node scripts/release/sidecars.mjs smoke --dir <dir with shareloom-llama-server> [--lib <engine library dir>]',
].join('\n')

/** @param {string} path */
const readJson = (path) => JSON.parse(readFileSync(join(repo, path), 'utf8'))

/** @param {string} triple */
function check(triple) {
  const expected = expectedSidecars(readJson('src-tauri/tauri.conf.json'), triple)
  const missing = expected.filter((path) => !existsSync(join(repo, path)))
  if (missing.length > 0) {
    throw new Error(`Missing sidecars for ${triple} (run npm run sidecars -- --target ${triple}): ${missing.join(', ')}`)
  }
  console.log(`Sidecars for ${triple}: ${expected.join(', ')}`)
}

/**
 * @param {string} dir
 * @param {string | undefined} libDir
 */
function smoke(dir, libDir) {
  const build = readJson('scripts/sidecars/sidecars.lock.json').build
  const exe = resolve(dir, `shareloom-llama-server${process.platform === 'win32' ? '.exe' : ''}`)
  const lib = resolve(libDir ?? dir)
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env }
  // On Windows the key is usually `Path`: a second `PATH` key next to it leaves the child's search path undefined.
  const pathKey =
    process.platform === 'win32'
      ? (Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH')
      : process.platform === 'linux'
        ? 'LD_LIBRARY_PATH'
        : null
  if (pathKey) env[pathKey] = env[pathKey] ? `${lib}${delimiter}${env[pathKey]}` : lib
  const result = spawnSync(exe, ['--version'], { cwd: lib, env, encoding: 'utf8', timeout: SMOKE_TIMEOUT_MS })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  console.log(`${exe} --version (cwd ${lib}):\n${output.trimEnd() || '(no output)'}`)
  if (result.error) throw new Error(`${exe} --version failed: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${exe} --version exited with ${result.status ?? result.signal}.`)
  if (!smokeOutputOk(output, build)) throw new Error(`${exe} --version does not name llama.cpp ${build}.`)
  console.log(`The engine runs and is llama.cpp ${build}.`)
}

/** @param {string[]} argv */
function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { target: { type: 'string' }, dir: { type: 'string' }, lib: { type: 'string' } },
    allowPositionals: true,
  })
  const [command, ...rest] = positionals
  if (rest.length === 0 && command === 'check' && values.target && !values.dir && !values.lib) return check(values.target)
  if (rest.length === 0 && command === 'smoke' && values.dir && !values.target) return smoke(values.dir, values.lib)
  throw new Error(USAGE)
}

// argv[1] is undefined under `node -e` and in the REPL, where pathToFileURL would throw.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
