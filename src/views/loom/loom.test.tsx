import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { modelById } from '../../catalogue/catalogue'
import { subscribeLoom } from '../../data/looms'
import { leaveLoom, removeMember, subscribeMembers } from '../../data/members'
import { subscribePresence } from '../../data/presence'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import type { Loom, Member, Presence, RuntimeStatus, UsageDoc } from '../../data/types'
import { clearMocks, mockCommands, sampleEndpoint, sampleIdentity } from '../../ipc/mocks'
import { go } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { internetPublic, lanPublic, members, models, splitPublic } from '../common/fixtures'
import { LoomsContext, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { renderView } from '../common/test-utils'
import { LoomView } from './LoomView'

vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../../shell/router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shell/router')>()), go: vi.fn(),
}))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/looms', () => ({ subscribeLoom: vi.fn() }))
vi.mock('../../data/members', () => ({ subscribeMembers: vi.fn(), removeMember: vi.fn(), leaveLoom: vi.fn() }))
vi.mock('../../data/presence', () => ({ subscribePresence: vi.fn() }))
vi.mock('../../data/usage', async (importOriginal) => ({
  usageDay: (await importOriginal<typeof import('../../data/usage')>()).usageDay, subscribeUsageForDay: vi.fn(),
}))

const ME = 'u-mira'
const OWNER = 'u-sofia'
const MY_MACHINE = sampleIdentity.machineId
const ID = internetPublic.id
const SMALL = models[0].name
const LARGE = models[1].name

type Runtime = RuntimeStatus['looms'][number]

const myLoom = (loom: Loom, role: MyLoom['role'], runtime: Runtime | null = null): MyLoom => ({
  loom, role, model: models.find((m) => m.id === loom.modelId), config: null, runtime,
})
const runtime = (loomId: string, state: Runtime['state']): Runtime => ({
  loomId, state, load: 0, layers: null, isHead: false, error: null,
  usage: { day: usageDay(new Date()), requestsServed: 0, tokensServed: 0, requestsMade: 0 },
})
const presence = (uid: string, state: Presence['state'], layers: [number, number] | null = null): Presence => ({
  uid, state, load: 0, givenMemoryGB: 12, layers, nodeAddr: null, lastSeen: 0,
})
const usage = (uid: string, requestsServed: number): UsageDoc => ({
  uid, day: usageDay(new Date()), requestsServed, tokensServed: requestsServed * 100, requestsMade: 0, updatedAt: Timestamp.now(),
})

/** LoomsContext as LoomsProvider would give it: `roleIn` follows `mine`. */
const loomsState = (mine: MyLoom[], ready: boolean): LoomsState => ({
  ready, configsReady: true, mine, pending: [], requestsByLoom: {}, pendingTotal: 0, runtimeStatus: null, progress: {}, diskUsage: [],
  roleIn: (loomId) => mine.find((m) => m.loom.id === loomId)?.role ?? null,
  refreshDisk: () => {}, deleteModel: async () => {},
})

let pushPresence: (p: Record<string, Presence>) => void = () => {}
let refusePresence: () => void = () => {}
let pushUsage: (u: UsageDoc[]) => void = () => {}

/** A deferred promise: the test settles it. */
function deferred() {
  let resolve: () => void = () => {}
  let reject: (e: unknown) => void = () => {}
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup(o: {
  loom?: Loom; uid?: string; mine?: MyLoom[]; ready?: boolean; tab?: string
  members?: Member[]; presence?: Record<string, Presence>; presencePending?: boolean; usage?: UsageDoc[]
} = {}) {
  const loom = o.loom ?? internetPublic
  vi.mocked(useSession).mockReturnValue({
    user: { uid: o.uid ?? ME } as User, displayName: o.uid === OWNER ? 'Sofia Marchetti' : 'Mira Lindqvist', identity: sampleIdentity,
  })
  vi.mocked(subscribeLoom).mockImplementation((_id, cb) => {
    cb(loom)
    return () => {}
  })
  vi.mocked(subscribeMembers).mockImplementation((_id, cb) => {
    cb(o.members ?? members)
    return () => {}
  })
  // LoomView and the Use tab each listen: a push reaches both.
  const presenceListeners = new Set<(p: Record<string, Presence>) => void>()
  pushPresence = (p) => act(() => {
    for (const cb of presenceListeners) cb(p)
  })
  const presenceRefusals = new Set<(e: Error) => void>()
  refusePresence = () => act(() => {
    for (const refuse of presenceRefusals) refuse(new Error('permission_denied at /presence: Client doesn\u2019t have permission'))
  })
  vi.mocked(subscribePresence).mockImplementation((_id, cb, opts) => {
    presenceListeners.add(cb)
    if (opts?.onError) presenceRefusals.add(opts.onError)
    if (!o.presencePending) cb(o.presence ?? {})
    return () => {
      presenceListeners.delete(cb)
      if (opts?.onError) presenceRefusals.delete(opts.onError)
    }
  })
  vi.mocked(subscribeUsageForDay).mockImplementation((_id, _day, cb) => {
    pushUsage = (u) => act(() => cb(u))
    cb(o.usage ?? [])
    return () => {}
  })
  const ui = (mine: MyLoom[], ready: boolean) => <LoomsContext value={loomsState(mine, ready)}><LoomView /></LoomsContext>
  const hash = `#loom/${loom.id}${o.tab ? `/${o.tab}` : ''}`
  const result = renderView(ui(o.mine ?? [myLoom(loom, o.uid === OWNER ? 'owner' : 'member')], o.ready ?? true), { hash })
  return { ...result, update: (mine: MyLoom[], ready = true) => result.rerender(ui(mine, ready)) }
}

/** A streaming chat answer the test feeds by hand; `cancelled` turns true when the reader cancels it. */
function chatStream() {
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
  const state = { cancelled: false }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c
    },
    cancel() {
      state.cancelled = true
    },
  })
  const enc = new TextEncoder()
  return {
    state,
    response: () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    push: (s: string) => act(async () => {
      ctrl?.enqueue(enc.encode(s))
    }),
    // After `[DONE]` the reader has already cancelled the body.
    close: () => act(async () => {
      if (!state.cancelled) ctrl?.close()
    }),
  }
}
const sseDelta = (content: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`
const sseThought = (text: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: text } }] })}\n\n`
const sseProgress = (processed: number, total: number) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: null } }], prompt_progress: { total, cache: 0, processed, time_ms: 5 } })}\n\n`
const SSE_DONE = 'data: [DONE]\n\n'
const errorAnswer = (status: number, code: string) => () =>
  new Response(JSON.stringify({ error: { message: 'From the endpoint', type: 'server_error', code } }), {
    status, headers: { 'Content-Type': 'application/json' },
  })

/** Stubs `fetch` with one answer per call, in order. */
function stubFetch(...answers: (() => Response)[]) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = answers.shift()
    if (!next) throw new Error('No answer left')
    return next()
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const othersServe = { 'm-nvidia': presence(OWNER, 'serving') }
const chatInput = () => screen.getByRole('textbox', { name: `Message ${SMALL}` })
const chatLog = () => screen.getByRole('region', { name: `Try ${SMALL}` }).querySelector('.chat__log') as HTMLElement
const chatItems = () => within(chatLog()).queryAllByRole('listitem').map((li) => li.textContent)

const tabs = () => screen.getByRole('group', { name: 'Loom sections' })
const tabNames = () => within(tabs()).getAllByRole('button').map((b) => b.textContent)
const rowOf = (name: RegExp) => screen.getByRole('rowheader', { name }).closest('tr') as HTMLTableRowElement
const segments = (name: string) => [...screen.getByRole('img', { name }).querySelectorAll<HTMLElement>('.segs__item')]
const stat = (label: string) => screen.getByText(label, { selector: '.stats dt' }).nextElementSibling?.textContent

beforeEach(() => {
  mockCommands()
  localStorage.clear()
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('redirects non-members to the join check once ready, not before', () => {
  const { update } = setup({ mine: [], ready: false })
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toBeInTheDocument()
  expect(screen.queryByRole('group', { name: 'Loom sections' })).not.toBeInTheDocument()
  expect(subscribeMembers).not.toHaveBeenCalled()
  expect(go).not.toHaveBeenCalled()

  update([], true)
  expect(go).toHaveBeenCalledExactlyOnceWith(`#join-check/${ID}`)
  cleanup()
  vi.mocked(go).mockClear()

  // A member whose looms arrive after the loom: stays, and the tabs show once ready.
  const member = setup({ mine: [], ready: false })
  member.update([myLoom(internetPublic, 'member')], true)
  expect(go).not.toHaveBeenCalled()
  expect(tabNames()).toEqual(['Overview', 'Use'])
  expect(subscribeMembers).toHaveBeenCalledWith(ID, expect.any(Function), expect.anything())
  expect(subscribeUsageForDay).toHaveBeenCalledWith(ID, usageDay(new Date()), expect.any(Function), expect.anything())
})

it('closed loom hides Requests and Settings', () => {
  const closed: Loom = { ...internetPublic, status: 'closed' }
  setup({ loom: closed, uid: OWNER, mine: [myLoom(closed, 'owner')], tab: 'requests' })
  expect(tabNames()).toEqual(['Overview', 'Use'])
  expect(within(tabs()).getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('heading', { level: 2, name: 'Request share' })).toBeInTheDocument()
  expect(screen.getByText('Closed', { selector: '.loom-head .net-chip' })).toBeInTheDocument()
})

it('header shows the ID with Copy and owner eyebrow', () => {
  const { container } = setup({ uid: OWNER, mine: [myLoom(internetPublic, 'owner', runtime(ID, 'idle'))] })
  expect(container.querySelector('.eyebrow')).toHaveTextContent(/^Owner$/)
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toHaveAttribute('tabindex', '-1')
  const head = container.querySelector('.loom-head') as HTMLElement
  expect(within(head).getByText(SMALL)).toBeInTheDocument()
  expect(within(head).getByText('Qwen3 · 5 GB')).toBeInTheDocument()
  expect(within(head).getByText('Internet')).toBeInTheDocument()
  expect(within(head).getByText('Public')).toBeInTheDocument()
  expect(within(head).queryByText('Closed')).not.toBeInTheDocument()

  const facts = within(head).getByText('Loom ID').closest('dl') as HTMLElement
  expect([...facts.querySelectorAll('dt')].map((dt) => dt.textContent)).toEqual(['Loom ID', 'Members', 'This machine'])
  expect(within(facts).getByText(ID, { selector: '.mono' })).toBeInTheDocument()
  const copy = within(facts).getByRole('button', { name: 'Copy loom ID' })
  expect(copy).toHaveClass('btn--xs')
  expect(within(facts).getByText(/2 \/ 12/)).toHaveTextContent('Members 2 / 12')
  expect(within(facts).getByText('Idle')).toHaveClass('status--waiting')

  // The owner can't leave: they transfer or close.
  expect(screen.queryByRole('button', { name: 'Leave loom' })).not.toBeInTheDocument()
})

it('members do not see Requests or Settings tabs', async () => {
  const { container, user } = setup({ tab: 'settings' })
  expect(container.querySelector('.eyebrow')).toHaveTextContent('Member · owned by Sofia Marchetti')
  expect(tabNames()).toEqual(['Overview', 'Use'])
  expect(within(tabs()).getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument()

  // The tab is in the hash.
  await user.click(within(tabs()).getByRole('button', { name: 'Use' }))
  expect(location.hash).toBe(`#loom/${ID}/use`)
  expect(within(tabs()).getByRole('button', { name: 'Use' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('heading', { level: 2, name: 'Local API' })).toBeInTheDocument()
  await user.click(within(tabs()).getByRole('button', { name: 'Overview' }))
  expect(location.hash).toBe(`#loom/${ID}`)
  expect(screen.getByRole('heading', { level: 2, name: 'Members' })).toBeInTheDocument()
})

const CANT_READ = /Can’t read who’s online/

it('shows members as Unknown, with a note, while presence is refused, until a retry gets through', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  setup({ presence: othersServe })
  expect(rowOf(/^Sofia Marchetti/).cells[4]).toHaveTextContent('Serving')
  expect(rowOf(/^Mira Lindqvist/).cells[4]).toHaveTextContent('Offline')
  expect(screen.queryByText(CANT_READ)).not.toBeInTheDocument()

  refusePresence()
  for (const name of [/^Sofia Marchetti/, /^Mira Lindqvist/]) expect(rowOf(name).cells[4]).toHaveTextContent(/^Unknown$/)
  expect(screen.getByText(CANT_READ)).toHaveTextContent('This clears once the owner’s Shareloom is open.')

  // `resubscribing` tries again after a second.
  expect(await within(rowOf(/^Sofia Marchetti/).cells[4]).findByText('Serving', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(rowOf(/^Mira Lindqvist/).cells[4]).toHaveTextContent('Offline')
  expect(screen.queryByText(CANT_READ)).not.toBeInTheDocument()
})

it('tells the owner Shareloom is fixing refused presence', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  setup({ uid: OWNER })
  refusePresence()
  expect(screen.getByText(CANT_READ)).toHaveTextContent('Shareloom is fixing this.')
})

it('shows Unknown without a note until the first presence snapshot', () => {
  setup({ presencePending: true })
  expect(rowOf(/^Sofia Marchetti/).cells[4]).toHaveTextContent('Unknown')
  expect(screen.queryByText(CANT_READ)).not.toBeInTheDocument()
  pushPresence({})
  expect(rowOf(/^Sofia Marchetti/).cells[4]).toHaveTextContent('Offline')
})

it('lan overview draws the split from presence with You and hatching', async () => {
  const lena: Member = { ...members[0], uid: 'u-lena', role: 'owner', displayName: 'Lena Vogel', machineId: 'm-lena', city: null }
  const jonas: Member = { ...members[0], uid: 'u-jonas', role: 'member', displayName: 'Jonas Berg', machineId: 'm-jonas', city: 'Hamburg' }
  const mira: Member = { ...members[1], role: 'member' }
  setup({
    loom: lanPublic, members: [jonas, mira, lena],
    presence: { [MY_MACHINE]: presence(ME, 'loading', [40, 63]), 'm-lena': presence('u-lena', 'serving', [0, 39]) },
  })

  const split = `${LARGE} layers by machine: Lena Vogel 0–39, Mira Lindqvist 40–63`
  const [first, second] = segments(split)
  expect(first).toHaveTextContent('Lena 0–39')
  expect(first).not.toHaveClass('is-you')
  expect(first).not.toHaveClass('is-pending')
  expect(first.style.flexGrow).toBe('40')
  expect(second).toHaveTextContent('You 40–63')
  expect(second).toHaveClass('is-you', 'is-pending')
  expect(second.style.flexGrow).toBe('24')
  expect(screen.getByText('64 layers · 2 machines')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the model split' }))
    .toHaveAccessibleDescription('Each machine holds a range of layers. Hatched: not serving yet.')
  expect(stat('Requests today')).toBe('0')
  expect(stat('Model')).toBe('34.8 GB')
  expect(screen.queryByText('Per machine')).not.toBeInTheDocument()

  // Layer holders first, by their first layer; 34.8 GB over 64 layers.
  expect(screen.getByRole('columnheader', { name: 'Layers' })).toBeInTheDocument()
  const rows = screen.getAllByRole('rowheader').map((th) => th.textContent)
  expect(rows).toEqual(['Lena VogelOwner', 'Mira LindqvistYou', 'Jonas Berg'])
  expect(rowOf(/^Lena Vogel/).cells[3]).toHaveTextContent('0–3921.8 GB')
  expect(rowOf(/^Lena Vogel/).cells[1]).toHaveTextContent(/^$/)
  expect(rowOf(/^Mira Lindqvist/)).toHaveClass('is-you')
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('40–6313.1 GB')
  expect(rowOf(/^Mira Lindqvist/).cells[4]).toHaveTextContent('Loading')
  expect(within(rowOf(/^Jonas Berg/).cells[3]).getByText('none')).toHaveClass('muted')
  expect(rowOf(/^Jonas Berg/).cells[1]).toHaveTextContent('Hamburg')
  expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent('Offline')

  pushPresence({})
  expect(screen.getByText('Starts at about 38 GB across the loom.')).toBeInTheDocument()
  expect(screen.getByText('64 layers · 0 machines')).toBeInTheDocument()
})

it('split internet overview draws the layer bar and Standing by rows', async () => {
  const standby: Member = { ...members[0], uid: 'u-jonas', role: 'member', displayName: 'Jonas Berg', machineId: 'm-jonas', city: 'Hamburg' }
  setup({
    loom: splitPublic, members: [members[0], members[1], standby],
    presence: { 'm-nvidia': presence(OWNER, 'serving', [0, 11]), [MY_MACHINE]: presence(ME, 'serving', [12, 23]),
      'm-jonas': { ...presence('u-jonas', 'idle'), standby: true } },
  })
  expect(screen.getByText('Internet · Split')).toBeInTheDocument()                    // header tag
  expect(screen.getByRole('columnheader', { name: 'Layers' })).toBeInTheDocument()
  expect(screen.getByText(`${modelById(splitPublic.modelId)!.layers} layers · 2 machines`)).toBeInTheDocument()   // gpt-oss-20b-mxfp4: 24 (LoomView resolves the loom's own model, :111)
  expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent('Standing by')
  expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent('Enough machines hold the model')
  expect(within(rowOf(/^Jonas Berg/).cells[3]).getByText('none')).toHaveClass('muted')
  expect(screen.queryByText('Request share')).not.toBeInTheDocument()
  // The approved mock's hint; the lan one leaves out standbys (lan has none).
  expect(screen.getByRole('button', { name: 'About the model split' }))
    .toHaveAccessibleDescription('Each machine holds a range of layers. Hatched: not serving yet. Standbys keep copies.')
})

it('split internet overview with a head alone shows one machine and why the others stand by', async () => {
  setup({
    loom: splitPublic, members: [members[0], members[1]],
    presence: { 'm-nvidia': presence(OWNER, 'serving', [0, 23]), [MY_MACHINE]: { ...presence(ME, 'idle'), standby: true } },
  })
  expect(screen.getByText('24 layers · 1 machine')).toBeInTheDocument()
  expect(segments(`${modelById(splitPublic.modelId)!.name} layers by machine: Sofia Marchetti 0–23`)).toHaveLength(1)
  expect(rowOf(/^Mira Lindqvist/).cells[4]).toHaveTextContent('Standing by')
  expect(rowOf(/^Mira Lindqvist/).cells[4]).toHaveTextContent('One machine holds the model')
  expect(within(rowOf(/^Mira Lindqvist/).cells[3]).getByText('none')).toHaveClass('muted')
  expect(rowOf(/^Sofia Marchetti/).cells[3]).toHaveTextContent('0–23')
})

it('internet overview shows request shares from usage', () => {
  setup({ usage: [usage(ME, 10), usage(OWNER, 30)], presence: { 'm-nvidia': presence(OWNER, 'serving') } })

  const share = `${SMALL} requests today by machine: Sofia Marchetti 75%, Mira Lindqvist 25%`
  const [first, second] = segments(share)
  expect(first).toHaveTextContent('Sofia 75%')
  expect(first.style.flexGrow).toBe('30')
  expect(second).toHaveTextContent('You 25%')
  expect(second).toHaveClass('is-you')
  expect(screen.getByText('2 machines · today')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the request share' }))
    .toHaveAccessibleDescription('Every machine holds the full model. The loom shares requests between them.')
  expect(stat('Requests today')).toBe('40')
  expect(stat('Per machine')).toBe('5 GB')

  expect(screen.getByRole('columnheader', { name: 'Requests' })).toBeInTheDocument()
  expect(rowOf(/^Sofia Marchetti/).cells[3]).toHaveTextContent('Full copy75%')
  expect(rowOf(/^Sofia Marchetti/).cells[4]).toHaveTextContent(/^Serving$/)
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('Full copy25%')
  expect(rowOf(/^Sofia Marchetti/).cells[2]).toHaveTextContent('NVIDIA GeForce RTX 4090')
  expect(rowOf(/^Mira Lindqvist/).cells[2]).toHaveTextContent('Apple M3 Pro, 36 GB')

  pushUsage([])
  expect(screen.getByText('Shares show once requests come in.')).toBeInTheDocument()
  expect(stat('Requests today')).toBe('0')
  // Still serving: a share of nothing yet.
  expect(rowOf(/^Sofia Marchetti/).cells[3]).toHaveTextContent('Full copy0%')
  expect(within(rowOf(/^Mira Lindqvist/).cells[3]).getByText('Full copy')).toHaveClass('muted')
})

it('owner removes a member once on a double click', async () => {
  const write = deferred()
  vi.mocked(removeMember).mockReturnValue(write.promise)
  const { user } = setup({ uid: OWNER, mine: [myLoom(internetPublic, 'owner')] })

  expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument()
  const buttons = screen.getAllByRole('button', { name: /^Remove/ })
  expect(buttons).toHaveLength(1)
  const remove = screen.getByRole('button', { name: 'Remove Mira Lindqvist' })
  await user.dblClick(remove)
  expect(removeMember).toHaveBeenCalledExactlyOnceWith(ID, ME)
  expect(remove).toBeDisabled()

  await act(async () => write.resolve())
  expect(announce).toHaveBeenCalledWith('Removed Mira Lindqvist')
  expect(remove).toBeEnabled()

  vi.mocked(removeMember).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(remove)
  expect(announce).toHaveBeenLastCalledWith('Couldn’t remove Mira Lindqvist. Try again.')
  expect(remove).toBeEnabled()
})

it('member leaves after confirming', async () => {
  const write = deferred()
  vi.mocked(leaveLoom).mockReturnValue(write.promise)
  const { user, update } = setup()
  const open = screen.getByRole('button', { name: 'Leave loom' })
  expect(open).toHaveClass('btn--glass', 'btn--danger')
  expect(open).toHaveAttribute('aria-expanded', 'false')

  await user.click(open)
  expect(open).toHaveAttribute('aria-expanded', 'true')
  const confirm = screen.getByText('Your machine stops serving Translators’ Guild. Its model stays on this machine.').closest('.confirm') as HTMLElement
  await user.click(within(confirm).getByRole('button', { name: 'Stay' }))
  expect(confirm).not.toBeVisible()
  expect(open).toHaveFocus()
  expect(leaveLoom).not.toHaveBeenCalled()

  await user.click(open)
  await user.dblClick(within(confirm).getByRole('button', { name: 'Leave loom' }))
  expect(leaveLoom).toHaveBeenCalledExactlyOnceWith(ID, ME)

  // The membership listener fires before the write resolves: no detour to the join check.
  update([])
  expect(go).not.toHaveBeenCalled()
  await act(async () => write.resolve())
  expect(go).toHaveBeenCalledExactlyOnceWith('#my-looms')
  expect(announce).toHaveBeenCalledWith('Left Translators’ Guild')

  // A failed leave: the membership comes back, nothing navigates.
  cleanup()
  vi.mocked(go).mockClear()
  const failing = deferred()
  vi.mocked(leaveLoom).mockReturnValue(failing.promise)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const again = setup()
  await again.user.click(screen.getByRole('button', { name: 'Leave loom' }))
  const confirm2 = screen.getByText('Your machine stops serving Translators’ Guild. Its model stays on this machine.').closest('.confirm') as HTMLElement
  await again.user.click(within(confirm2).getByRole('button', { name: 'Leave loom' }))
  again.update([])
  await act(async () => failing.reject(new Error('offline')))
  again.update([myLoom(internetPublic, 'member')])
  expect(announce).toHaveBeenLastCalledWith('Couldn’t leave the loom. Try again.')
  expect(go).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Leave loom' })).toBeEnabled()
})

it('Use shows endpoint, loom ID as model, masked key with reveal', async () => {
  const { user } = setup({ tab: 'use' })
  const endpoint = await screen.findByRole('textbox', { name: 'Endpoint' })
  expect(endpoint).toHaveValue('http://127.0.0.1:4141/v1')
  expect(endpoint).toHaveAttribute('readonly')
  expect(screen.getByRole('textbox', { name: 'Model' })).toHaveValue(ID)
  const key = screen.getByRole('textbox', { name: 'API key' })
  expect(key).toHaveValue(`sl-4Qm9T${'•'.repeat(12)}Klm`)
  for (const what of ['endpoint', 'model name', 'API key', 'curl command']) {
    expect(screen.getByRole('button', { name: `Copy ${what}` })).toBeInTheDocument()
  }

  const reveal = screen.getByRole('button', { name: 'Show API key' })
  expect(reveal).toHaveAttribute('aria-pressed', 'false')
  await user.click(reveal)
  expect(reveal).toHaveAttribute('aria-pressed', 'true')
  expect(key).toHaveValue(sampleEndpoint.apiKey)
  await user.click(reveal)
  expect(key).toHaveValue(`sl-4Qm9T${'•'.repeat(12)}Klm`)

  expect(screen.getByLabelText('curl')).toHaveTextContent(
    `curl http://127.0.0.1:4141/v1/chat/completions \\ -H "Authorization: Bearer $SHARELOOM_API_KEY" \\ -H "Content-Type: application/json" \\ -d '{"model": "${ID}", "messages": [{"role": "user", "content": "Hello"}]}'`,
  )
  expect(screen.getByRole('button', { name: 'About the chat' })).toHaveAccessibleDescription('The machine that answers can read your prompt.')
  expect(screen.getByText('No messages yet.')).toBeInTheDocument()
  expect(screen.getByRole('region', { name: `Try ${SMALL}` })).toBeInTheDocument()
})

it('chat input is disabled until a machine in the loom serves', async () => {
  const { update } = setup({ tab: 'use', mine: [myLoom(internetPublic, 'member', runtime(ID, 'idle'))] })
  const input = screen.getByRole('textbox', { name: `Message ${SMALL}` })
  const send = screen.getByRole('button', { name: 'Send' })
  expect(input).toBeDisabled()
  expect(send).toBeDisabled()
  expect(screen.getByText('Chat starts when this loom serves.')).toBeInTheDocument()

  pushPresence({ 'm-nvidia': presence(OWNER, 'serving'), [MY_MACHINE]: presence(ME, 'idle') })
  expect(input).toBeEnabled()
  expect(send).toBeEnabled()
  expect(screen.getByText('1 machine serving')).toBeInTheDocument()
  expect(screen.queryByText('Chat starts when this loom serves.')).not.toBeInTheDocument()

  // This machine serves before its presence lands.
  pushPresence({})
  expect(input).toBeDisabled()
  update([myLoom(internetPublic, 'member', runtime(ID, 'serving'))])
  expect(input).toBeEnabled()
  expect(screen.getByText('0 machines serving')).toBeInTheDocument()
  await screen.findByRole('textbox', { name: 'Endpoint' })
})

it('chat is enabled when another machine serves even if mine is paused', async () => {
  setup({
    tab: 'use', mine: [myLoom(internetPublic, 'member', runtime(ID, 'paused'))],
    presence: { ...othersServe, [MY_MACHINE]: presence(ME, 'paused') },
  })
  expect(chatInput()).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(screen.getByText('1 machine serving')).toBeInTheDocument()
  expect(screen.queryByText('Chat starts when this loom serves.')).not.toBeInTheDocument()
  await screen.findByRole('textbox', { name: 'Endpoint' })
})

it('sends a message and renders the streamed reply', async () => {
  const first = chatStream()
  const second = chatStream()
  const fetch = stubFetch(first.response, second.response)
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await user.type(chatInput(), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  expect(fetch).toHaveBeenCalledOnce()
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe(`${sampleEndpoint.url}/chat/completions`)
  expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${sampleEndpoint.apiKey}`)
  expect(JSON.parse(String(init?.body))).toEqual({ model: ID, messages: [{ role: 'user', content: 'Hello' }], stream: true, return_progress: true })
  expect(chatInput()).toHaveValue('')

  // While the reply streams, Send is Stop; the model's thought shows as a status, never as text.
  expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
  expect(screen.queryByText('No messages yet.')).not.toBeInTheDocument()
  await first.push(sseThought('The user greets me.'))
  await waitFor(() => expect(chatItems()).toEqual(['YouHello', `${SMALL}Thinking`]))
  const [mine, reply] = within(chatLog()).getAllByRole('listitem')
  expect(mine).toHaveClass('msg', 'msg--you')
  expect(reply).toHaveClass('msg', 'msg--model')

  await first.push(sseDelta('Hi'))
  await first.push(sseDelta(' there.'))
  await waitFor(() => expect(chatItems()).toEqual(['YouHello', `${SMALL}Hi there.`]))
  await first.push(SSE_DONE)
  await first.close()
  await screen.findByRole('button', { name: 'Send' })
  expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()

  // The next message carries the conversation so far.
  await user.type(chatInput(), 'Count to 3')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).messages).toEqual([
    { role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hi there.' }, { role: 'user', content: 'Count to 3' },
  ])
  await second.push(sseDelta('1, 2, 3') + SSE_DONE)
  await second.close()
  await screen.findByRole('button', { name: 'Send' })
  expect(chatItems()).toEqual(['YouHello', `${SMALL}Hi there.`, 'YouCount to 3', `${SMALL}1, 2, 3`])
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('the Thinking switch is on by default on a copies loom and off on a split internet loom', async () => {
  const { unmount } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  expect(screen.getByRole('switch', { name: 'Thinking' })).toBeChecked()
  expect(screen.getByRole('button', { name: 'About thinking' })).toHaveAccessibleDescription('Off answers sooner. On reasons first: better on maths and code.')
  unmount()
  setup({ tab: 'use', presence: othersServe, loom: { ...splitPublic, modelId: models[0].id } })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  expect(screen.getByRole('switch', { name: 'Thinking' })).not.toBeChecked()
})

it('the Thinking switch applies to the next message and is remembered per loom', async () => {
  const first = chatStream()
  const second = chatStream()
  const fetch = stubFetch(first.response, second.response)
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  const sw = screen.getByRole('switch', { name: 'Thinking' })
  await user.click(sw) // off
  expect(localStorage.getItem(`shareloom.thinking.${ID}`)).toBe('off')
  await user.type(chatInput(), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
    model: ID, messages: [{ role: 'user', content: 'Hello' }], stream: true, return_progress: true,
    chat_template_kwargs: { enable_thinking: false },
  })
  await first.push(sseDelta('Hi') + SSE_DONE)
  await first.close()
  await screen.findByRole('button', { name: 'Send' })
  await user.click(sw) // on again, mid-chat
  await user.type(chatInput(), 'More')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).not.toHaveProperty('chat_template_kwargs')
})

it('the Thinking switch comes back as it was left on this loom', async () => {
  const first = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await first.user.click(screen.getByRole('switch', { name: 'Thinking' }))
  first.unmount()
  setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  expect(screen.getByRole('switch', { name: 'Thinking' })).not.toBeChecked()
})

it('gpt-oss gets the low-effort fields and its own hint', async () => {
  const first = chatStream()
  const fetch = stubFetch(first.response)
  const { user } = setup({ tab: 'use', presence: othersServe, loom: { ...internetPublic, modelId: 'gpt-oss-20b-mxfp4' } })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  expect(screen.getByRole('button', { name: 'About thinking' })).toHaveAccessibleDescription('gpt-oss always thinks a little. Off thinks less.')
  await user.click(screen.getByRole('switch', { name: 'Thinking' }))
  await user.type(screen.getByRole('textbox', { name: /^Message / }), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).reasoning_effort).toBe('low')
})

it('no switch for a model that always answers directly', async () => {
  setup({ tab: 'use', presence: othersServe, loom: { ...internetPublic, modelId: 'ministral-3-14b-q4km' } })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  expect(screen.queryByRole('switch', { name: 'Thinking' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'About thinking' })).not.toBeInTheDocument()
})

it('a split internet loom on a model that always answers directly sends the plain body', async () => {
  const first = chatStream()
  const fetch = stubFetch(first.response)
  const loom = { ...splitPublic, modelId: 'ministral-3-14b-q4km' }
  const { user } = setup({ tab: 'use', presence: othersServe, loom })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await user.type(screen.getByRole('textbox', { name: /^Message / }), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
    model: loom.id, messages: [{ role: 'user', content: 'Hello' }], stream: true, return_progress: true,
  })
})

it('shows the wait for the first word, then the reply alone', async () => {
  const stream = chatStream()
  stubFetch(stream.response)
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await user.type(chatInput(), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  // Nothing heard yet: the dots alone.
  expect(chatItems()).toEqual(['YouHello', SMALL])
  expect(screen.queryByRole('status')).not.toBeInTheDocument()

  await stream.push(sseProgress(31, 62))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Reading the chat, 50%'))
  await stream.push(sseThought('Let me see.'))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Thinking'))

  await stream.push(sseDelta('Hi'))
  await waitFor(() => expect(chatItems()).toEqual(['YouHello', `${SMALL}Hi`]))
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  await stream.push(SSE_DONE)
  await stream.close()
  await screen.findByRole('button', { name: 'Send' })
})

it('a new message starts its wait from the dots', async () => {
  const first = chatStream()
  const second = chatStream()
  stubFetch(first.response, second.response)
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await user.type(chatInput(), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await first.push(sseThought('Hm.'))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Thinking'))
  await first.push(sseDelta('Hi') + SSE_DONE)
  await first.close()
  await screen.findByRole('button', { name: 'Send' })

  await user.type(chatInput(), 'Again')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  await second.push(sseDelta('Yes') + SSE_DONE)
  await second.close()
  await screen.findByRole('button', { name: 'Send' })
})

it('shows the no-machine-serving message', async () => {
  stubFetch(errorAnswer(503, 'no_machine_serving'), errorAnswer(401, 'invalid_api_key'), () => {
    throw new TypeError('Failed to fetch')
  })
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await user.type(chatInput(), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  const msg = await screen.findByText('No machine is serving this model right now.')
  expect(msg).toHaveClass('hint', 'is-warn')
  expect(msg).toHaveAttribute('role', 'alert')
  // The question stays; no empty reply is left behind.
  expect(chatItems()).toEqual(['YouHello'])
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()

  await user.type(chatInput(), 'Again')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('The API key was rejected.')
  expect(screen.queryByText('No machine is serving this model right now.')).not.toBeInTheDocument()

  // Anything else, here the endpoint unreachable.
  await user.type(chatInput(), 'Once more')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('Something went wrong. Try again.')
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(chatItems()).toEqual(['YouHello', 'YouAgain', 'YouOnce more'])
})

it('Stop aborts a streaming reply', async () => {
  const s = chatStream()
  const fetch = stubFetch(s.response)
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await user.type(chatInput(), 'Write a long story')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await s.push(sseDelta('Once upon'))
  await waitFor(() => expect(chatItems()).toEqual(['YouWrite a long story', `${SMALL}Once upon`]))

  // Stop stays usable when the loom stops serving mid-reply.
  const stop = screen.getByRole('button', { name: 'Stop' })
  pushPresence({})
  expect(chatInput()).toBeDisabled()
  expect(stop).toBeEnabled()
  pushPresence(othersServe)

  await user.click(stop)
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
  await waitFor(() => expect(s.state.cancelled).toBe(true))
  const send = await screen.findByRole('button', { name: 'Send' })
  expect(send).toHaveFocus()
  // The partial reply stays; stopping isn't an error.
  expect(chatItems()).toEqual(['YouWrite a long story', `${SMALL}Once upon`])
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('does not persist chat history', async () => {
  const s = chatStream()
  const fetch = stubFetch(s.response)
  const first = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await first.user.type(chatInput(), 'Remember me')
  await first.user.click(screen.getByRole('button', { name: 'Send' }))
  await s.push(sseDelta('No.') + SSE_DONE)
  await s.close()
  await screen.findByRole('button', { name: 'Send' })
  expect(chatItems()).toEqual(['YouRemember me', `${SMALL}No.`])
  first.unmount()

  setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  expect(screen.getByText('No messages yet.')).toBeInTheDocument()
  expect(chatItems()).toEqual([])
  expect(screen.queryByText('Remember me')).not.toBeInTheDocument()

  // The only request went to the local endpoint; nothing was written anywhere.
  expect(fetch).toHaveBeenCalledOnce()
  expect(fetch.mock.calls[0][0]).toBe(`${sampleEndpoint.url}/chat/completions`)
  expect(removeMember).not.toHaveBeenCalled()
  expect(leaveLoom).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
  expect(sessionStorage.length).toBe(0)
})
