// Renders one scenario outside Tauri (`?s=<name>`), runs its steps, then fills `<pre id="audit">` for `shoot.mjs`.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { SignInScreen } from '../../auth/SignInScreen'
import { emitMockEvent, mockCommands } from '../../ipc/mocks'
import { SignedInShell } from '../../shell/SignedInShell'
import '../../styles/index.css'
import { runAudit } from './audit'
import { harnessUser, scenarioFrom, type Step } from './scenarios'

/** Inside Chrome's `--virtual-time-budget=4000`, with room left for the shot. */
const SETTLE_MS = 3000
/** Long enough for the views' `listen` calls to land, before any scenario event. */
const LISTEN_MS = 100
const STEP_WAIT_MS = 2000
const STEP_POLL_MS = 25
const STEP_GAP_MS = 50

const problems: string[] = []
const keep = (text: string) => problems.push(text.slice(0, 300))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

addEventListener('error', (e) => keep(`error: ${e.message}`))
addEventListener('unhandledrejection', (e) => keep(`rejection: ${String(e.reason)}`))
document.addEventListener('securitypolicyviolation', (e) => keep(`csp: ${e.violatedDirective} refused ${e.blockedURI.slice(0, 80)}`))
for (const level of ['warn', 'error'] as const) {
  const real = console[level].bind(console)
  console[level] = (...args: unknown[]) => {
    keep(`${level}: ${args.map(String).join(' ')}`)
    real(...args)
  }
}

// The join check's rows need 5.6 s to reveal, past the budget; under reduced motion they take none.
const realMatchMedia = window.matchMedia.bind(window)
Object.assign(window, {
  matchMedia: (query: string) => (query === '(prefers-reduced-motion: reduce)' ? ({ matches: true, media: query } as MediaQueryList) : realMatchMedia(query)),
})

// The chat's endpoint is a real port on this machine, where a live loom may be listening, and the CSP allows it. So no
// chat request leaves the page: each gets the scenario's next reply.
const realFetch = window.fetch.bind(window)
const chatReplies = [...(scenarioFrom(location.search)?.chat ?? [])]
window.fetch = (input, init) => {
  if (!String(input).endsWith('/chat/completions')) return realFetch(input, init)
  const content = chatReplies.shift() ?? ''
  const body = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\ndata: [DONE]\n\n`
  return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
}

function ready(selector: string, text: string | undefined): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>(selector)].find((el) =>
    (text === undefined || el.textContent?.trim() === text) && !(el as HTMLButtonElement).disabled)
}

async function target(selector: string, text?: string): Promise<HTMLElement> {
  for (let waited = 0; waited < STEP_WAIT_MS; waited += STEP_POLL_MS) {
    const el = ready(selector, text)
    if (el) return el
    await wait(STEP_POLL_MS)
  }
  throw new Error(`no ${selector}${text === undefined ? '' : ` with text "${text}"`}`)
}

/** Sets a controlled input the way typing does: through the native setter, so React sees a change. */
function fill(el: HTMLElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

async function runSteps(steps: Step[]) {
  try {
    for (const step of steps) {
      if ('fill' in step) fill(await target(step.fill), step.value)
      else (await target(step.click, step.text)).click()
      await wait(STEP_GAP_MS)
    }
  } catch (e) {
    keep(`step failed: ${String(e)}`)
  }
}

const auditEl = document.getElementById('audit')!
const name = new URLSearchParams(location.search).get('s') ?? ''
const scenario = scenarioFrom(location.search)

async function run() {
  if (!scenario) {
    auditEl.textContent = JSON.stringify({ scenario: name, error: `Unknown scenario "${name}"` })
    return
  }
  mockCommands(scenario.commands)
  if (scenario.hash) history.replaceState(null, '', `${location.search}${scenario.hash}`)
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      {scenario.surface === 'signin'
        ? <div className="app"><SignInScreen /></div>
        : <SignedInShell user={harnessUser} />}
    </StrictMode>,
  )
  if (scenario.progress) {
    await wait(LISTEN_MS)
    for (const progress of scenario.progress) await emitMockEvent('model://progress', progress)
  }
  await Promise.all([wait(SETTLE_MS), runSteps(scenario.steps ?? [])])
  await document.fonts.ready
  auditEl.textContent = JSON.stringify(runAudit(name, problems))
}

void run()
