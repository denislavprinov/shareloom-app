// npm run harness:shoot -- <scenario> [--size 1180x820] --out <dir>
// Serves the harness build, shoots one scenario with headless Chrome (<out>/<scenario>-<size>.png), prints the page's
// audit and stops its own preview. One user at a time: it binds port 1421 with --strictPort.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 1421
const DEFAULT_SIZE = '1180x820'
const USAGE = 'Usage: npm run harness:shoot -- <scenario> [--size 1180x820] --out <dir>'
const READY_WAIT_MS = 20_000
const READY_POLL_MS = 100
const STOP_WAIT_MS = 5_000
const CHROME_TIMEOUT_MS = 90_000
const DUMP_MAX_BYTES = 64 * 1024 * 1024

export function parseArgs(argv) {
  let scenario
  let out
  let size = DEFAULT_SIZE
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out') out = argv[++i]
    else if (arg === '--size') size = argv[++i]
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}. ${USAGE}`)
    else if (scenario === undefined) scenario = arg
    else throw new Error(`Unexpected argument ${arg}. ${USAGE}`)
  }
  if (!scenario) throw new Error(`Name a scenario. ${USAGE}`)
  if (!out) throw new Error(`--out needs a dir. ${USAGE}`)
  const m = /^(\d+)x(\d+)$/.exec(size ?? '')
  if (!m) throw new Error(`--size is <width>x<height>. ${USAGE}`)
  return { scenario, size, width: Number(m[1]), height: Number(m[2]), out }
}

export const pngName = (scenario, size) => `${scenario}-${size}.png`

// Not 127.0.0.1: preview listens on [::1] here.
export const scenarioUrl = (scenario) => `http://localhost:${PORT}/?s=${encodeURIComponent(scenario)}`

// The comma matters: `--window-size=1180x820` lays the page out at 756x469 at load, though the PNG still comes out 1180x820.
export const chromeArgs = ({ out, width, height }) => [
  '--headless=new', `--user-data-dir=${join(out, 'chrome')}`, '--hide-scrollbars', `--window-size=${width},${height}`, '--virtual-time-budget=4000',
]

/** The JSON in `<pre id="audit">` of a `--dump-dom`. */
export function readAudit(html) {
  const text = /<pre id="audit"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1]
  if (!text) throw new Error('The page never filled the audit: its script failed, or it needs longer than the virtual time budget.')
  return JSON.parse(text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&nbsp;', ' ').replaceAll('&amp;', '&'))
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms))

async function answers(url) {
  try {
    return (await fetch(url)).ok
  } catch {
    return false
  }
}

async function startPreview(repo) {
  const url = `http://localhost:${PORT}/`
  // Checked first, or the poll below could take another harness's answer for ours while our preview exits on the busy port.
  if (await answers(url)) throw new Error(`Port ${PORT} is in use. See lsof -nP -iTCP:${PORT} -sTCP:LISTEN.`)
  const args = [join(repo, 'node_modules/vite/bin/vite.js'), 'preview', '--config', 'vite.harness.config.ts', '--port', String(PORT), '--strictPort']
  const preview = spawn(process.execPath, args, { cwd: repo, stdio: 'ignore' })
  const deadline = Date.now() + READY_WAIT_MS
  while (Date.now() < deadline) {
    if (preview.exitCode !== null) throw new Error(`vite preview exited with code ${preview.exitCode}. See lsof -nP -iTCP:${PORT} -sTCP:LISTEN.`)
    if (await answers(url)) return preview
    await delay(READY_POLL_MS)
  }
  await stopPreview(preview)
  throw new Error(`vite preview didn't answer on ${url} within ${READY_WAIT_MS / 1000} s.`)
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Stops the preview this script started, by its PID, and confirms it's gone. */
async function stopPreview(preview) {
  const { pid } = preview
  const gone = new Promise((done) => preview.once('exit', done))
  if (preview.exitCode === null && preview.signalCode === null) {
    preview.kill('SIGTERM')
    await Promise.race([gone, delay(STOP_WAIT_MS)])
    if (alive(pid)) {
      preview.kill('SIGKILL')
      await Promise.race([gone, delay(STOP_WAIT_MS)])
    }
  }
  if (alive(pid)) throw new Error(`vite preview (PID ${pid}) is still running.`)
}

function chrome(args) {
  const run = spawnSync(CHROME, args, { encoding: 'utf8', maxBuffer: DUMP_MAX_BYTES, timeout: CHROME_TIMEOUT_MS })
  if (run.error) throw new Error(`Chrome failed: ${run.error.message}`)
  if (run.status !== 0) throw new Error(`Chrome exited with ${run.status ?? run.signal}: ${run.stderr.slice(-500)}`)
  return run.stdout
}

async function main() {
  const { scenario, size, width, height, out: rawOut } = parseArgs(process.argv.slice(2))
  const out = resolve(rawOut)
  mkdirSync(out, { recursive: true })
  const png = join(out, pngName(scenario, size))
  const url = scenarioUrl(scenario)
  const repo = fileURLToPath(new URL('../..', import.meta.url))
  const base = chromeArgs({ out, width, height })

  const preview = await startPreview(repo)
  const stop = () => {
    preview.kill('SIGTERM')
    process.exit(130)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let audit
  try {
    chrome([...base, `--screenshot=${png}`, url])
    if (!existsSync(png)) throw new Error(`Chrome wrote no ${png}.`)
    audit = readAudit(chrome([...base, '--dump-dom', url]))
  } finally {
    await stopPreview(preview)
  }
  if (audit.error) throw new Error(audit.error)
  console.log(JSON.stringify({ png, ...audit }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
}
