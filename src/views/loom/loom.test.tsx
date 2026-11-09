import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { artFor, artUrl, threadOf } from '../../components/art'
import { subscribeLoom } from '../../data/looms'
import { leaveLoom, removeMember, subscribeMembers } from '../../data/members'
import { subscribeHead, subscribePresence } from '../../data/presence'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import type { Head, Loom, Member, Presence, RuntimeStatus, UsageDoc } from '../../data/types'
import { clearMocks, mockCommands, sampleEndpoint, sampleIdentity } from '../../ipc/mocks'
import { go } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { internetPublic, lanPublic, members, models, splitPublic } from '../common/fixtures'
import { LoomsContext, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { WAITS_FOR_ROOM } from '../common/status'
import { renderView } from '../common/test-utils'
import { Bars } from './Bars'
import { LoomView } from './LoomView'

vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../../shell/router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shell/router')>()), go: vi.fn(),
}))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/looms', () => ({ subscribeLoom: vi.fn() }))
vi.mock('../../data/members', () => ({ subscribeMembers: vi.fn(), removeMember: vi.fn(), leaveLoom: vi.fn() }))
vi.mock('../../data/presence', () => ({ subscribePresence: vi.fn(), subscribeHead: vi.fn() }))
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
  loom, role, model: models.find((m) => m.id === loom.modelId), config: null, member: null, runtime,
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
let pushMembers: (m: Member[]) => void = () => {}
let pushHead: (h: Head | null) => void = () => {}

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
  members?: Member[]; membersPending?: boolean; presence?: Record<string, Presence>; presencePending?: boolean; usage?: UsageDoc[]; head?: Head | null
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
    pushMembers = (m) => act(() => cb(m))
    if (!o.membersPending) cb(o.members ?? members)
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
  vi.mocked(subscribeHead).mockImplementation((_id, cb) => {
    pushHead = (h) => act(() => cb(h))
    cb(o.head ?? null)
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
const tile = (label: string) => screen.getByText(label, { selector: '.tile h3 span' }).closest('.tile') as HTMLElement
const tileNumber = (label: string) => tile(label).querySelector('.dn')
const columns = () => screen.getAllByRole('columnheader').map((h) => h.textContent)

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
  expect(screen.getByRole('heading', { level: 2, name: 'Request share today' })).toBeInTheDocument()
})

it('closed loom shows Closed in the eyebrow', () => {
  const closed: Loom = { ...internetPublic, status: 'closed' }
  const { container } = setup({ loom: closed, uid: OWNER, mine: [myLoom(closed, 'owner')] })
  expect(container.querySelector('.eyebrow')).toHaveTextContent(/^OwnerInternetPublicClosed$/)
  expect(container.querySelectorAll('.eyebrow .pipe')).toHaveLength(3)
})

it('header shows the ID with Copy and owner eyebrow', () => {
  const { container } = setup({ uid: OWNER, mine: [myLoom(internetPublic, 'owner', runtime(ID, 'idle'))] })
  expect(container.querySelector('.eyebrow')).toHaveTextContent(/^OwnerInternetPublic$/)
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toHaveAttribute('tabindex', '-1')
  const hero = container.querySelector('.hero') as HTMLElement
  expect(within(hero).getByText(SMALL)).toHaveClass('mchip', 'mchip--dark')
  expect(within(hero).getByText('5 GB · full copy on every machine')).toHaveClass('hint', 'num')
  expect(within(hero).queryByText('Closed')).not.toBeInTheDocument()

  const foot = container.querySelector('.hero__foot') as HTMLElement
  expect(within(foot).getByText('Loom ID')).toHaveClass('hint')
  expect(within(foot).getByText(ID, { selector: '.mono' })).toBeInTheDocument()
  expect(within(foot).getByRole('button', { name: 'Copy loom ID' })).toHaveClass('btn--glass', 'btn--s')

  // The owner can't leave: they transfer or close.
  expect(screen.queryByRole('button', { name: 'Leave loom' })).not.toBeInTheDocument()
})

it('members do not see Requests or Settings tabs', async () => {
  const { container, user } = setup({ tab: 'settings' })
  expect(container.querySelector('.eyebrow')).toHaveTextContent(/^Memberowned by Sofia MarchettiInternet$/)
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

// The hero's data: a split (`lanPublic` needs 38 GB) with enough given, and how to read its rings.
const LENA: Member = { ...members[0], uid: 'u-lena', role: 'owner', displayName: 'Lena Vogel', machineId: 'm-lena', city: null }
const MIRA: Member = { ...members[1], role: 'member' }
const giving = (m: Member, gb: number): Member => ({ ...m, givenMemoryGB: gb, computePct: 80 })
const COVERED = [giving(LENA, 20), giving(MIRA, 18)]
const PLACED = { 'm-lena': presence('u-lena', 'serving', [0, 39]), [MY_MACHINE]: presence(ME, 'serving', [40, 63]) }
const LARGE_HINT = '34.8 GB · 64 layers'
const NEEDS_HINT = 'Needs 38 GB · 64 layers'
const ringLabels = () => [...document.querySelectorAll('.ring__l')].map((l) => l.textContent)
function ring(label: string) {
  const box = screen.getByText(label, { selector: '.ring__l' }).closest('.ring') as HTMLElement
  const fg = box.querySelector('.ring__fg') as SVGElement
  return { value: box.querySelector('.ring__v')?.textContent, fg, dash: fg.style.strokeDasharray }
}

it('owner tabs Overview, Use, Requests, Settings', () => {
  setup({ uid: OWNER, mine: [myLoom(internetPublic, 'owner')] })
  expect(tabNames()).toEqual(['Overview', 'Use', 'Requests', 'Settings'])
  expect(tabs()).toHaveClass('seg', 'seg--dark')
  expect(tabs().parentElement).toHaveClass('hero__foot')
})

it('member tabs Overview, Use', () => {
  setup()
  expect(tabNames()).toEqual(['Overview', 'Use'])
  expect(tabs()).toHaveClass('seg--dark')
})

it('eyebrow Owner | Local network | Private', () => {
  const mineHere: Loom = { ...lanPublic, visibility: 'private' }
  const { container } = setup({ loom: mineHere, uid: OWNER, mine: [myLoom(mineHere, 'owner')] })
  const eyebrow = container.querySelector('.eyebrow') as HTMLElement
  expect(eyebrow).toHaveTextContent(/^OwnerLocal networkPrivate$/)
  expect(within(eyebrow).getByText('Owner')).toHaveClass('tag', 'tag--owner-dark')
  expect(eyebrow.querySelectorAll('.pipe')).toHaveLength(2)
})

it('member eyebrow "owned by Kenji Watanabe"', () => {
  const theirs: Loom = { ...internetPublic, ownerName: 'Kenji Watanabe' }
  const { container } = setup({ loom: theirs, mine: [myLoom(theirs, 'member')] })
  const eyebrow = container.querySelector('.eyebrow') as HTMLElement
  expect(eyebrow).toHaveTextContent(/^Memberowned by Kenji WatanabeInternet$/)
  expect(eyebrow.querySelector('.tag')).toBeNull()
  expect(eyebrow.querySelectorAll('.pipe')).toHaveLength(2)
})

it('the last word of the name is the title’s second line, and the h1’s name reads whole', () => {
  setup()
  const h1 = screen.getByRole('heading', { level: 1, name: 'Translators’ Guild' })
  expect(h1).toHaveClass('display')
  expect(h1.querySelector('.dim')).toHaveTextContent(/^Guild$/)
  cleanup()

  const oneWord: Loom = { ...internetPublic, name: 'Guild' }
  setup({ loom: oneWord, mine: [myLoom(oneWord, 'member')] })
  expect(screen.getByRole('heading', { level: 1, name: 'Guild' }).querySelector('.dim')).toBeNull()
})

it('comb when placed', () => {
  setup({ loom: lanPublic, members: COVERED, presence: PLACED })
  const comb = screen.getByRole('img', { name: '64 layers by machine: Lena 40, You 24' })
  const bars = [...comb.querySelectorAll('i')]
  expect(bars).toHaveLength(64)
  expect(bars.filter((b) => b.classList.contains('on'))).toHaveLength(24)
  expect(bars[0]).not.toHaveClass('on')
  expect(bars[0]).not.toHaveClass('b')
  expect(bars[39]).not.toHaveClass('b')
  expect(bars[40]).toHaveClass('on', 'b')
  expect(bars[0].style.height).toBe('100%')
  expect(bars[40].style.height).toBe('71%')   // 28 + 72 × 24/40
  expect(screen.getByText('64 layers', { selector: '.comb-card span' })).toBeInTheDocument()
  expect(screen.getByText('2 machines · You 40–63')).toHaveClass('hint')
  expect(screen.getByText(LARGE_HINT)).toBeInTheDocument()
  expect(ringLabels()).toEqual([])
})

it('comb when this machine holds no layers: no You', () => {
  setup({ loom: lanPublic, members: COVERED, presence: { 'm-lena': presence('u-lena', 'serving', [0, 63]), [MY_MACHINE]: presence(ME, 'idle') } })
  expect(screen.getByRole('img', { name: '64 layers by machine: Lena 64' })).toBeInTheDocument()
  expect(screen.getByText('1 machine')).toHaveClass('hint')
})

it('comb leaves out a holder who is no longer a member', () => {
  setup({ loom: lanPublic, members: COVERED, presence: { ...PLACED, 'm-gone': presence('u-gone', 'serving', [0, 5]) } })
  expect(screen.getByRole('img', { name: '64 layers by machine: Lena 40, You 24' })).toBeInTheDocument()
  expect(screen.getByText('2 machines · You 40–63')).toBeInTheDocument()
})

it('share rings on copies: Seats 92%, Your share 8%', () => {
  const lab: Loom = { ...internetPublic, cap: 12, memberCount: 11 }
  setup({ loom: lab, mine: [myLoom(lab, 'member')], usage: [usage(ME, 8), usage(OWNER, 92)] })
  expect(ringLabels()).toEqual(['Seats', 'Your share'])
  expect(ring('Seats')).toMatchObject({ value: '92%', dash: '69.0 100' })
  expect(ring('Seats').fg).toHaveClass('ring__fg--cyan')
  expect(ring('Your share')).toMatchObject({ value: '8%', dash: '6.0 100' })
  expect(ring('Your share').fg).not.toHaveClass('ring__fg--cyan')
  expect(ring('Your share').fg).not.toHaveClass('ring__fg--lime')
  expect(document.querySelector('.comb')).toBeNull()
})

it('memory rings when short: Memory 95%, Seats 100%', () => {
  const jonas: Member = { ...members[0], uid: 'u-jonas', role: 'member', displayName: 'Jonas Berg', machineId: 'm-jonas' }
  const harbour: Loom = { ...splitPublic, modelId: 'qwen3.8-27b-q4km', cap: 3, memberCount: 3 }
  // Everyone still reads Serving with layers, as a worker does for minutes after its pipes close: the memory state wins.
  const stale = { 'm-nvidia': presence(OWNER, 'serving', [0, 40]), [MY_MACHINE]: presence(ME, 'serving', [41, 50]), 'm-jonas': presence('u-jonas', 'serving', [51, 63]) }
  for (const role of ['member', 'owner'] as const) {
    setup({
      loom: harbour, uid: role === 'owner' ? OWNER : ME, mine: [myLoom(harbour, role, runtime(harbour.id, 'serving'))],
      members: [giving(members[0], 18), giving(members[1], 1.5), giving(jonas, 1.5)], presence: stale,
    })
    expect(ringLabels()).toEqual(['Memory', 'Seats'])
    expect(ring('Memory')).toMatchObject({ value: '95%', dash: '71.3 100' })
    expect(ring('Memory').fg).toHaveClass('ring__fg--lime')
    expect(ring('Seats')).toMatchObject({ value: '100%', dash: '75.0 100' })
    expect(ring('Seats').fg).toHaveClass('ring__fg--cyan')
    expect(document.querySelector('.comb')).toBeNull()
    expect(screen.getByText('Needs 22.2 GB · 64 layers')).toHaveClass('hint', 'num')
    cleanup()
  }
})

it('short online with enough given: memory rings, even with layers still in presence', () => {
  setup({ loom: lanPublic, members: COVERED, presence: { ...PLACED, 'm-lena': presence('u-lena', 'paused', [0, 39]) } })
  expect(ringLabels()).toEqual(['Memory', 'Seats'])
  expect(ring('Memory').value).toBe('100%')
  expect(document.querySelector('.comb')).toBeNull()
  expect(screen.getByText(NEEDS_HINT)).toBeInTheDocument()
})

it('enough, nothing placed yet: memory rings and the model’s size', () => {
  setup({ loom: lanPublic, members: COVERED, presence: { 'm-lena': presence('u-lena', 'idle'), [MY_MACHINE]: presence(ME, 'idle') } })
  expect(ringLabels()).toEqual(['Memory', 'Seats'])
  expect(ring('Seats').value).toBe('50%')
  expect(screen.getByText(LARGE_HINT)).toBeInTheDocument()
})

it('Loom ID copies', async () => {
  const { user, container } = setup()
  const foot = container.querySelector('.hero__foot') as HTMLElement
  expect(within(foot).getByText(ID, { selector: '.mono' })).toBeInTheDocument()
  const write = vi.spyOn(navigator.clipboard, 'writeText')
  await user.click(within(foot).getByRole('button', { name: 'Copy loom ID' }))
  expect(write).toHaveBeenCalledWith(ID)
  expect(await within(foot).findByText('Copied')).toBeInTheDocument()
  expect(announce).toHaveBeenCalledWith('Copied')
})

it('art follows the model', () => {
  const { container } = setup({ loom: lanPublic, mine: [myLoom(lanPublic, 'member')] })
  expect(container.querySelector('.hero__art')).toHaveAttribute('src', artUrl(artFor(lanPublic.modelId)))
  expect(container.querySelector('.hero')).toHaveClass(`t${threadOf(lanPublic.modelId)}`)
  expect(container.querySelector('.sheet')).toHaveClass(`t${threadOf(lanPublic.modelId)}`)
  expect(screen.getByText(LARGE, { selector: '.hero .mchip--dark' })).toBeInTheDocument()
  cleanup()

  const small = setup()
  expect(small.container.querySelector('.hero__art')).toHaveAttribute('src', artUrl(artFor(internetPublic.modelId)))
  expect(artFor(internetPublic.modelId)).not.toBe(artFor(lanPublic.modelId))
})

it('a model the catalogue doesn’t have: the art for all, no tabs, a note to update', () => {
  const unknown: Loom = { ...internetPublic, modelId: 'from-a-newer-app' }
  const { container } = setup({ loom: unknown, mine: [myLoom(unknown, 'member')] })
  expect(container.querySelector('.hero__art')).toHaveAttribute('src', artUrl('all'))
  expect(screen.queryByRole('group', { name: 'Loom sections' })).not.toBeInTheDocument()
  expect(screen.getByText('Update Shareloom to use this loom.')).toBeInTheDocument()
  expect(container.querySelector('.hero__side')).toBeNull()
  expect(within(container.querySelector('.hero__foot') as HTMLElement).getByText(ID, { selector: '.mono' })).toBeInTheDocument()
})

it('keeps the one h1 and its focus through the load, and a missing loom says so', () => {
  vi.mocked(useSession).mockReturnValue({ user: { uid: ME } as User, displayName: 'Mira Lindqvist', identity: sampleIdentity })
  let land: (l: Loom | null) => void = () => {}
  vi.mocked(subscribeLoom).mockImplementation((_id, cb) => {
    land = (l) => act(() => cb(l))
    return () => {}
  })
  vi.mocked(subscribeMembers).mockImplementation(() => () => {})
  vi.mocked(subscribePresence).mockImplementation(() => () => {})
  vi.mocked(subscribeUsageForDay).mockImplementation(() => () => {})
  const ui = <LoomsContext value={loomsState([myLoom(internetPublic, 'member')], true)}><LoomView /></LoomsContext>
  const { container } = renderView(ui, { hash: `#loom/${ID}` })
  const h1 = screen.getByRole('heading', { level: 1, name: ID })
  h1.focus()
  land(internetPublic)
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toBe(h1)
  expect(h1).toHaveFocus()
  land(null)
  expect(screen.getByText('No loom with that ID.')).toBeInTheDocument()
  expect(container.querySelector('.hero__foot')).toBeNull()
  expect(container.querySelector('.eyebrow')).toBeNull()
})

it('Leave stays reachable for a member', async () => {
  const harbour: Loom = { ...splitPublic, modelId: 'qwen3.8-27b-q4km' }
  for (const loom of [internetPublic, lanPublic, harbour]) {
    const { container } = setup({ loom, mine: [myLoom(loom, 'member')] })
    const leave = within(container.querySelector('.sheet') as HTMLElement).getByRole('button', { name: 'Leave loom' })
    expect(leave).toHaveClass('btn', 'btn--danger')
    expect(leave).not.toHaveClass('btn--glass')
    cleanup()
  }

  // The confirm sits on the sheet too, where glass is white on nearly white.
  const { user, container } = setup()
  await user.click(screen.getByRole('button', { name: 'Leave loom' }))
  for (const b of within(container.querySelector('#leave-confirm') as HTMLElement).getAllByRole('button')) expect(b).not.toHaveClass('btn--glass')
})

it('presence not live: state comes from given alone, no "Waiting for" while refused', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  // No snapshot yet.
  setup({ loom: lanPublic, members: COVERED, presencePending: true })
  expect(ring('Memory').value).toBe('100%')
  expect(screen.getByText(LARGE_HINT)).toBeInTheDocument()
  expect(screen.queryByText(/Waiting for/)).not.toBeInTheDocument()
  cleanup()

  // Refused: `setPresence({})` isn't a loom with nobody online.
  setup({ loom: lanPublic, members: COVERED, presence: PLACED })
  expect(document.querySelector('.comb')).toBeInTheDocument()
  refusePresence()
  expect(document.querySelector('.comb')).toBeNull()
  expect(ring('Memory').value).toBe('100%')
  expect(screen.getByText(LARGE_HINT)).toBeInTheDocument()
  expect(screen.queryByText(NEEDS_HINT)).not.toBeInTheDocument()
  expect(screen.queryByText(/Waiting for/)).not.toBeInTheDocument()
  cleanup()

  // A live snapshot with nobody online is what does wait.
  setup({ loom: lanPublic, members: COVERED, presence: {} })
  expect(screen.getByText(NEEDS_HINT)).toBeInTheDocument()
})

it('no memory rings before the first members snapshot', () => {
  setup({ loom: lanPublic, membersPending: true })
  expect(ringLabels()).toEqual([])
  expect(document.querySelector('.hero__side')).toBeNull()
  expect(screen.getByText(LARGE_HINT)).toBeInTheDocument()
  pushMembers(COVERED)
  expect(ringLabels()).toEqual(['Memory', 'Seats'])
  cleanup()

  // Copies draw nothing from the members.
  setup({ membersPending: true })
  expect(ringLabels()).toEqual(['Seats', 'Your share'])
})

it('legacy members count their presence amount: a serving legacy loom isn’t short', () => {
  const amounts = {
    'm-lena': { ...presence('u-lena', 'serving', [0, 39]), givenMemoryGB: 20 },
    [MY_MACHINE]: { ...presence(ME, 'serving', [40, 63]), givenMemoryGB: 18 },
  }
  setup({ loom: lanPublic, members: [LENA, MIRA], presence: amounts })
  expect(screen.getByRole('img', { name: '64 layers by machine: Lena 40, You 24' })).toBeInTheDocument()
  expect(ringLabels()).toEqual([])
  expect(screen.queryByText(NEEDS_HINT)).not.toBeInTheDocument()
  expect(tileNumber('Memory given')).toHaveTextContent('38/38 GB')
})

it('legacy: my own amount falls back to my config, and a peer with neither counts nothing', () => {
  const lenaOnly = { 'm-lena': { ...presence('u-lena', 'serving', [0, 63]), givenMemoryGB: 19 } }
  const config = { memoryGB: 19, gpuCapPct: 80, runWhen: 'always' as const, paused: false, updatedAt: Timestamp.now() }
  setup({ loom: lanPublic, mine: [{ ...myLoom(lanPublic, 'member'), config }], members: [LENA, MIRA], presence: lenaOnly })
  expect(ring('Memory').value).toBe('100%')   // 19 + 19 of 38; I'm not online, so it reads short online
  cleanup()

  setup({ loom: lanPublic, members: [LENA, MIRA], presence: lenaOnly })
  expect(ring('Memory').value).toBe('50%')
})

it('copies with no requests today: Your share 0%', () => {
  setup({ usage: [] })
  expect(ring('Your share')).toMatchObject({ value: '0%', dash: '0.0 100' })
})

it('listens to the head of a split loom only, and only as a member', () => {
  setup({ loom: lanPublic, mine: [myLoom(lanPublic, 'member')] })
  expect(subscribeHead).toHaveBeenCalledExactlyOnceWith(lanPublic.id, expect.any(Function), expect.anything())
  cleanup()
  vi.mocked(subscribeHead).mockClear()

  setup({ loom: splitPublic, mine: [myLoom(splitPublic, 'member')] })
  expect(subscribeHead).toHaveBeenCalledExactlyOnceWith(splitPublic.id, expect.any(Function), expect.anything())
  cleanup()
  vi.mocked(subscribeHead).mockClear()

  setup()
  expect(subscribeHead).not.toHaveBeenCalled()
  cleanup()

  setup({ loom: lanPublic, mine: [] })
  expect(subscribeHead).not.toHaveBeenCalled()
})

const CANT_READ = /Can’t read who’s online/

it('shows members as Unknown, with a note, while presence is refused, until a retry gets through', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  setup({ presence: othersServe })
  expect(rowOf(/^Sofia Marchetti/).cells[3]).toHaveTextContent('Serving')
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('Offline')
  expect(screen.queryByText(CANT_READ)).not.toBeInTheDocument()

  refusePresence()
  for (const name of [/^Sofia Marchetti/, /^Mira Lindqvist/]) expect(rowOf(name).cells[3]).toHaveTextContent(/^Unknown$/)
  expect(screen.getByText(CANT_READ)).toHaveTextContent('This clears once the owner’s Shareloom is open.')

  // `resubscribing` tries again after a second.
  expect(await within(rowOf(/^Sofia Marchetti/).cells[3]).findByText('Serving', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('Offline')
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
  expect(rowOf(/^Sofia Marchetti/).cells[3]).toHaveTextContent('Unknown')
  expect(screen.queryByText(CANT_READ)).not.toBeInTheDocument()
  pushPresence({})
  expect(rowOf(/^Sofia Marchetti/).cells[3]).toHaveTextContent('Offline')
})

// The Overview of a split: `lanPublic` shows the Gauge, an internet split the Stack.
const JONAS: Member = { ...members[0], uid: 'u-jonas', role: 'member', displayName: 'Jonas Berg', machineId: 'm-jonas', city: 'Hamburg' }
const ISABEL: Member = { ...members[0], uid: 'u-isabel', role: 'member', displayName: 'Isabel Costa', machineId: 'm-isabel', city: null }
const SAM: Member = { ...members[0], uid: 'u-sam', role: 'member', displayName: 'Sam Okafor', machineId: 'm-sam', city: null }
const YUKI: Member = { ...members[0], uid: 'u-yuki', role: 'member', displayName: 'Yuki Tanaka', machineId: 'm-yuki', city: null }
const standingBy = (uid: string): Presence => ({ ...presence(uid, 'idle'), standby: true })
// 19 GB over 64 layers, as on LoomInternetSplit.
const OWLS: Loom = { ...splitPublic, modelId: 'qwen3.8-27b-q4km' }
const OWLS_PLACED = {
  'm-nvidia': presence(OWNER, 'serving', [0, 23]), [MY_MACHINE]: presence(ME, 'serving', [24, 43]), 'm-isabel': presence('u-isabel', 'serving', [44, 63]),
} satisfies Record<string, Presence>
const headOf = (machineId: string, uid: string): Head => ({ machineId, uid, since: 0 })
const servingLayers = (loomId: string, layers: [number, number]): Runtime => ({ ...runtime(loomId, 'serving'), layers })

it('lan overview draws the gauge from presence, with You', async () => {
  const mira: Member = { ...members[1], role: 'member' }
  setup({
    loom: lanPublic, members: [JONAS, giving(mira, 18), giving(LENA, 20)],
    presence: { [MY_MACHINE]: presence(ME, 'loading', [40, 63]), 'm-lena': presence('u-lena', 'serving', [0, 39]) },
    head: headOf('m-lena', 'u-lena'),
  })

  const gauge = screen.getByRole('img', { name: 'Layers by machine: Lena Vogel 0–39, Mira Lindqvist 40–63' })
  expect(gauge).toHaveClass('gauge')
  expect(document.querySelector('.stack')).toBeNull()
  expect(document.querySelector('.segs')).toBeNull()
  expect(screen.getByRole('heading', { level: 2, name: 'Model split' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the model split' })).toHaveAccessibleDescription('Each machine holds a range of layers.')

  // One tick per layer, from -80° to 80°: the head's first tick, then Lena's plain ticks, then mine.
  const ticks = [...gauge.querySelectorAll<HTMLElement>('.gauge__t')]
  expect(ticks).toHaveLength(64)
  expect(ticks[0].style.transform).toBe('rotate(-80.00deg) translateY(-150px)')
  expect(ticks[63].style.transform).toBe('rotate(80.00deg) translateY(-150px)')
  expect(ticks[0]).toHaveClass('head')
  expect(ticks[1].className).toBe('gauge__t')
  expect(ticks[39].className).toBe('gauge__t')
  expect(ticks[40]).toHaveClass('you')
  expect(ticks[63]).toHaveClass('you')

  const centre = gauge.querySelector('.gauge__c') as HTMLElement
  expect(within(centre).getByText('Your layers')).toHaveClass('hint')
  expect(centre.querySelector('.dn')).toHaveTextContent('24/64')
  expect(within(centre).getByText('40–63')).toHaveClass('hint')

  // Layer holders first, by their first layer; 34.8 GB over 64 layers.
  expect(columns()).toEqual(['Member', 'Machine', 'Gives', 'Layers', 'Status'])
  const rows = screen.getAllByRole('rowheader').map((th) => th.querySelector('.who__n')?.textContent)
  expect(rows).toEqual(['Lena Vogel Owner', 'Mira Lindqvist You', 'Jonas Berg'])
  expect(rowOf(/^Lena Vogel/).cells[3]).toHaveTextContent('0–3921.8 GB')
  expect(rowOf(/^Mira Lindqvist/)).toHaveClass('is-you')
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('40–6313.1 GB')
  expect(within(rowOf(/^Mira Lindqvist/).cells[4]).getByText('Loading')).toHaveClass('pill', 'pill--loading')
  expect(rowOf(/^Jonas Berg/).cells[3]).toHaveTextContent(/^none$/)
  expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent('Offline')

  pushPresence({ [MY_MACHINE]: presence(ME, 'idle'), 'm-lena': presence('u-lena', 'idle') })
  expect(screen.getByText('Starts at about 38 GB across the loom.')).toBeInTheDocument()
  expect(document.querySelector('.gauge')).toBeNull()
})

it('gauge places each avatar on the arc, at the middle of its range, and alternates the others’ ticks', () => {
  const people: [Member, [number, number]][] = [
    [{ ...MIRA, displayName: 'Mira Lindqvist' }, [0, 15]], [{ ...JONAS, displayName: 'Jonas Weber' }, [16, 29]], [{ ...ISABEL, displayName: 'Lea Hoffmann' }, [30, 47]],
    [{ ...SAM, displayName: 'Priya Nair' }, [48, 57]], [{ ...YUKI, displayName: 'Tomás Ruiz' }, [58, 63]],
  ]
  setup({
    loom: lanPublic, members: people.map(([m]) => m),
    presence: Object.fromEntries(people.map(([m, layers]) => [m.machineId, presence(m.uid, 'serving', layers)])),
    head: headOf(MY_MACHINE, ME),
  })
  const gauge = screen.getByRole('img', { name: /^Layers by machine: Mira Lindqvist 0–15/ })
  const avatars = [...gauge.querySelectorAll<HTMLElement>('.gauge__a')]
  // The artboard's own numbers.
  expect(avatars.map((a) => [a.textContent, a.title, a.style.left, a.style.top])).toEqual([
    ['ML', 'Mira Lindqvist, layers 0–15', '15.3px', '114.1px'],
    ['JW', 'Jonas Weber, layers 16–29', '101.2px', '36.9px'],
    ['LH', 'Lea Hoffmann, layers 30–47', '224px', '31.5px'],
    ['PN', 'Priya Nair, layers 48–57', '312px', '94.3px'],
    ['TR', 'Tomás Ruiz, layers 58–63', '339.8px', '150.2px'],
  ])
  expect(avatars[0]).toHaveClass('av', 'av--0')
  // A person's colour is the one the table gives them.
  expect(avatars[1].className).toContain(rowOf(/^Jonas Weber/).querySelector('.av')!.className)

  const ticks = [...gauge.querySelectorAll<HTMLElement>('.gauge__t')]
  expect(ticks[17]).toHaveClass('alt')    // Jonas
  expect(ticks[31].className).toBe('gauge__t')    // Lea
  expect(ticks[50]).toHaveClass('alt')    // Priya
  expect(ticks[60].className).toBe('gauge__t')    // Tomás
})

it('gauge when this machine holds no layers: no You and "none"', () => {
  setup({ loom: lanPublic, members: COVERED, presence: { 'm-lena': presence('u-lena', 'serving', [0, 63]), [MY_MACHINE]: presence(ME, 'idle') } })
  const gauge = screen.getByRole('img', { name: 'Layers by machine: Lena Vogel 0–63' })
  expect(gauge.querySelector('.gauge__t.you')).toBeNull()
  const centre = gauge.querySelector('.gauge__c') as HTMLElement
  expect(centre.querySelector('.dn')).toHaveTextContent('0/64')
  expect(within(centre).getByText('none')).toHaveClass('hint')
})

it('split internet overview draws the stack and Standing by rows', () => {
  setup({
    loom: OWLS, mine: [myLoom(OWLS, 'member')], members: [members[0], members[1], ISABEL, JONAS],
    presence: { ...OWLS_PLACED, 'm-jonas': standingBy('u-jonas') }, head: headOf('m-nvidia', OWNER),
  })
  expect(document.querySelector('.eyebrow')).toHaveTextContent('Internet · Split')
  expect(document.querySelector('.gauge')).toBeNull()
  expect(screen.queryByText('Request share')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the model split' }))
    .toHaveAccessibleDescription('Each machine holds a range of layers. Standbys keep copies.')

  const stack = screen.getByRole('img', { name: 'Layers by machine: Sofia Marchetti 0–23, Mira Lindqvist 24–43, Isabel Costa 44–63' })
  const blocks = [...stack.querySelectorAll<HTMLElement>('.sblk')]
  expect(blocks.map((b) => b.className)).toEqual(['sblk sblk--a', 'sblk sblk--b', 'sblk sblk--c'])
  expect(blocks[0]).toHaveTextContent('Sofia · head0–23NVIDIA GeForce RTX 40907.1 GB')
  expect(blocks[1]).toHaveTextContent('You24–43Apple M3 Pro5.9 GB')
  expect(blocks[2]).toHaveTextContent('Isabel44–63NVIDIA GeForce RTX 40905.9 GB')
  // The artboard's own heights, axis and line.
  expect(blocks.map((b) => b.style.height)).toEqual(['89px', '74px', '74px'])
  const axis = [...stack.querySelectorAll<HTMLElement>('.stack__axis span')]
  expect(axis.map((a) => [a.textContent, a.style.height])).toEqual([['0', '92px'], ['24', '77px'], ['44', '']])
  expect((stack.querySelector('.stack__now') as HTMLElement).style.top).toBe('90px')
  expect(stack.querySelector('.stack__nowl')).toHaveTextContent(/^You$/)

  expect(columns()).toEqual(['Member', 'Machine', 'Gives', 'Layers', 'Status'])
  expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent('Standing by')
  expect(rowOf(/^Jonas Berg/).cells[3]).toHaveTextContent(/^none$/)
})

it('stack: no You line when this machine holds no layers, and a short range keeps room for its text', () => {
  setup({
    loom: OWLS, mine: [myLoom(OWLS, 'member')], members: [members[0], members[1], ISABEL],
    presence: { 'm-nvidia': presence(OWNER, 'serving', [0, 60]), 'm-isabel': presence('u-isabel', 'serving', [61, 63]), [MY_MACHINE]: presence(ME, 'idle') },
  })
  const stack = screen.getByRole('img', { name: /^Layers by machine/ })
  expect(stack.querySelector('.stack__now')).toBeNull()
  expect([...stack.querySelectorAll<HTMLElement>('.sblk')].map((b) => b.style.height)).toEqual(['226px', '74px'])
  expect(screen.queryByText('Standing by', { selector: '.hint' })).not.toBeInTheDocument()
})

it('Gives column shows "9 GB" and "80% of the GPU"', () => {
  setup({ loom: lanPublic, members: [{ ...MIRA, givenMemoryGB: 9, computePct: 80 }, giving(LENA, 29)], presence: PLACED })
  const cell = rowOf(/^Mira Lindqvist/).cells[2]
  expect(cell).toHaveTextContent('9 GB80% of the GPU')
  expect(within(cell).getByText('80% of the GPU').tagName).toBe('SMALL')
})

it('legacy member shows –', () => {
  // Presence has an amount, 12 GB: the memory state counts it, this column doesn't.
  setup({ loom: lanPublic, members: [LENA, giving(MIRA, 18)], presence: PLACED })
  expect(rowOf(/^Lena Vogel/).cells[2]).toHaveTextContent(/^–$/)
})

it('a member sees Gives and no Remove', () => {
  setup({ loom: lanPublic, mine: [myLoom(lanPublic, 'member')], members: COVERED, presence: PLACED })
  expect(rowOf(/^Lena Vogel/).cells[2]).toHaveTextContent('20 GB80% of the GPU')
  expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument()
})

it('Layers shows "0–15" and "8.7 GB", or "none"', () => {
  setup({
    loom: lanPublic, members: [giving(MIRA, 9), giving(LENA, 29)],
    presence: { [MY_MACHINE]: presence(ME, 'serving', [0, 15]), 'm-lena': presence('u-lena', 'idle') },
  })
  const cell = rowOf(/^Mira Lindqvist/).cells[3]
  expect(cell).toHaveTextContent('0–158.7 GB')
  expect(within(cell).getByText('8.7 GB').tagName).toBe('SMALL')
  expect(rowOf(/^Lena Vogel/).cells[3]).toHaveTextContent(/^none$/)
})

it('Standing by listed with avatars', () => {
  setup({
    loom: OWLS, mine: [myLoom(OWLS, 'member')], members: [members[0], members[1], ISABEL, SAM, YUKI, JONAS],
    presence: { ...OWLS_PLACED, 'm-sam': standingBy('u-sam'), 'm-yuki': standingBy('u-yuki'), 'm-jonas': presence('u-jonas', 'idle') },
  })
  const line = screen.getByText('Standing by', { selector: '.hint' }).parentElement as HTMLElement
  const avatars = [...line.querySelectorAll('.av')]
  expect(avatars.map((a) => a.textContent)).toEqual(['SO', 'YT'])
  expect(avatars[0]).toHaveAttribute('aria-hidden', 'true')
  expect(avatars[0].className).toBe(rowOf(/^Sam Okafor/).querySelector('.av')!.className)
  expect(rowOf(/^Sam Okafor/).cells[4]).toHaveTextContent('Standing by')
  // Idle isn't standing by.
  expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent(/^Idle$/)
})

it('no city, no "last seen"', () => {
  for (const loom of [lanPublic, internetPublic]) {
    setup({ loom, members: [JONAS, MIRA], presence: { [MY_MACHINE]: presence(ME, 'idle') } })
    expect(screen.queryByText('Hamburg')).not.toBeInTheDocument()
    expect(screen.queryByText('Berlin')).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'City' })).not.toBeInTheDocument()
    expect(document.querySelector('.who__s')).toBeNull()
    expect(screen.queryByText(/last seen/i)).not.toBeInTheDocument()
    expect(rowOf(/^Jonas Berg/).querySelector('.pill--offline')).toHaveTextContent(/^Offline$/)
    cleanup()
  }
})

it('head gets "· head" from subscribeHead', () => {
  const mine = [myLoom(lanPublic, 'member', servingLayers(lanPublic.id, [40, 63]))]
  setup({ loom: lanPublic, mine, members: COVERED, presence: PLACED, head: headOf('m-lena', 'u-lena') })
  const centre = document.querySelector('.gauge__c') as HTMLElement
  expect(within(centre).getByText('40–63')).toBeInTheDocument()
  expect(within(tile('This machine')).getByText('layers 40–63 of 64')).toBeInTheDocument()
  expect(document.querySelectorAll('.gauge__t.head')).toHaveLength(1)
  expect(document.querySelectorAll('.gauge__t')[0]).toHaveClass('head')

  // The runtime still says it isn't head: the listener is what counts.
  pushHead(headOf(MY_MACHINE, ME))
  expect(within(centre).getByText('40–63 · head')).toBeInTheDocument()
  expect(within(tile('This machine')).getByText('layers 40–63 of 64 · head')).toBeInTheDocument()
  expect(document.querySelectorAll('.gauge__t')[40]).toHaveClass('head')

  // No head yet: nobody is marked.
  pushHead(null)
  expect(within(centre).getByText('40–63')).toBeInTheDocument()
  expect(document.querySelector('.gauge__t.head')).toBeNull()
  cleanup()

  setup({ loom: OWLS, mine: [myLoom(OWLS, 'member')], members: [members[0], members[1], ISABEL], presence: OWLS_PLACED, head: headOf(MY_MACHINE, ME) })
  const blocks = [...document.querySelectorAll('.sblk__top')]
  expect(blocks.map((b) => b.firstElementChild?.textContent)).toEqual(['Sofia', 'You · head', 'Isabel'])
})

it('split tiles: requests, memory given, members, this machine', () => {
  const mine = [myLoom(lanPublic, 'member', servingLayers(lanPublic.id, [40, 63]))]
  setup({ loom: lanPublic, mine, members: COVERED, presence: PLACED, usage: [usage(ME, 312), usage('u-lena', 2106)] })
  expect(document.querySelector('.dash .tiles.tiles--2')).toBeInTheDocument()

  expect(within(tile('Requests')).getByRole('heading', { name: 'Requests today' })).toBeInTheDocument()
  expect(tileNumber('Requests')).toHaveTextContent(/^2,418$/)

  expect(within(tile('Memory given')).getByRole('heading', { name: 'Memory given needs 38 GB' })).toBeInTheDocument()
  expect(tileNumber('Memory given')).toHaveTextContent('38/38 GB')
  expect(tileNumber('Memory given')).toHaveClass('dn--m')
  expect(tileNumber('Memory given')?.querySelector('small')).toHaveTextContent('/38 GB')

  expect(within(tile('Members')).getByRole('heading', { name: `Members of ${lanPublic.cap}` })).toBeInTheDocument()
  expect(tileNumber('Members')).toHaveTextContent(`${lanPublic.memberCount}/${lanPublic.cap}`)

  expect(within(tile('This machine')).getByRole('heading', { name: 'This machine 312 served today' })).toBeInTheDocument()
  expect(within(tile('This machine')).getByText('Serving')).toHaveClass('pill', 'pill--serving')
  expect(within(tile('This machine')).getByText('layers 40–63 of 64')).toHaveClass('hint')
})

it('this machine tile follows my status: paused, and idle before the core reports', () => {
  const paused = { memoryGB: 18, gpuCapPct: 80, runWhen: 'always' as const, paused: true, updatedAt: Timestamp.now() }
  setup({ loom: lanPublic, mine: [{ ...myLoom(lanPublic, 'member', runtime(lanPublic.id, 'serving')), config: paused }], members: COVERED, presence: PLACED })
  expect(within(tile('This machine')).getByText('Paused')).toHaveClass('pill--paused')
  cleanup()

  setup({ loom: lanPublic, members: COVERED, presence: PLACED })
  expect(within(tile('This machine')).getByText('Idle')).toHaveClass('pill--waiting')
  expect(within(tile('This machine')).getByRole('heading', { name: 'This machine 0 served today' })).toBeInTheDocument()
})

// As on LoomShort: every seat taken, 21 of 22.2 GB given, and everyone online.
const HARBOUR: Loom = { ...splitPublic, modelId: 'qwen3.8-27b-q4km', cap: 3, memberCount: 3 }
const HARBOUR_OWNER: Member = { ...MIRA, role: 'owner' }
const WEBER: Member = { ...members[0], uid: 'u-jonas', role: 'member', displayName: 'Jonas Weber', machineId: 'm-jonas' }
const NAIR: Member = { ...members[0], uid: 'u-priya', role: 'member', displayName: 'Priya Nair', machineId: 'm-priya' }
const SHORT_MEMBERS = [giving(WEBER, 1.5), giving(HARBOUR_OWNER, 18), giving(NAIR, 1.5)]
const SHORT_ONLINE = { [MY_MACHINE]: presence(ME, 'idle'), 'm-jonas': presence('u-jonas', 'idle'), 'm-priya': presence('u-priya', 'idle') }
const STILL_SERVING = {
  [MY_MACHINE]: presence(ME, 'serving', [0, 40]), 'm-jonas': presence('u-jonas', 'serving', [41, 50]), 'm-priya': presence('u-priya', 'serving', [51, 63]),
}
const shortLoom = (role: MyLoom['role'], o: Parameters<typeof setup>[0] = {}) => setup({
  loom: HARBOUR, mine: [myLoom(o.loom ?? HARBOUR, role, runtime(HARBOUR.id, 'idle'))], members: SHORT_MEMBERS, presence: SHORT_ONLINE, ...o,
})
const memoryCard = () => screen.getByRole('heading', { level: 2, name: 'Memory given' }).closest('section') as HTMLElement
const segItems = () => [...document.querySelectorAll<HTMLElement>('.segs .segs__i')]
const confirmBox = () => document.querySelector('.confirm') as HTMLElement
const EVERY_SEAT = 'Every seat is taken and it’s still 1.2 GB short.'

it('short hides Comb and overrides runtime', () => {
  // A worker's own runtime still reads Serving, and every presence still holds layers, for minutes after its pipes close.
  const mine = [myLoom(HARBOUR, 'member', servingLayers(HARBOUR.id, [0, 40]))]
  shortLoom('member', { mine, presence: STILL_SERVING, head: headOf(MY_MACHINE, ME) })
  expect(screen.getByText('Waiting for 1.2 GB')).toHaveClass('pill', 'pill--waiting')
  expect(ringLabels()).toEqual(['Memory', 'Seats'])
  for (const drawing of ['.comb', '.gauge', '.stack', '.dash']) expect(document.querySelector(drawing)).toBeNull()
  expect(screen.queryByText('Serving')).not.toBeInTheDocument()
  expect(columns()).toEqual(['Member', 'Machine', 'Gives', 'Status'])
  expect(rowOf(/^Jonas Weber/).cells[3]).toHaveTextContent('IdleNeeds 1.2 GB more')
})

it('Memory given card: "21/22.2 GB", segs per member, Short', () => {
  shortLoom('owner')
  const card = memoryCard()
  expect(card).toHaveClass('card', `t${threadOf(HARBOUR.modelId)}`)
  expect(within(card).getByRole('button', { name: 'About memory given' }))
    .toHaveAccessibleDescription('What members chose to give, online or not. The model starts once the machines online cover it.')
  const number = card.querySelector('.dn') as HTMLElement
  expect(number).toHaveClass('dn--s')
  expect(number).toHaveTextContent('21/22.2 GB')
  expect(number.querySelector('small')).toHaveTextContent('/22.2 GB')

  // You first, then largest first, whatever order the members come in.
  expect(within(card).getByRole('img', { name: '21 of 22.2 GB given: you 18 GB, Jonas 1.5 GB, Priya 1.5 GB, 1.2 GB short' })).toHaveClass('segs')
  expect(segItems().map((s) => s.querySelector('.segs__cap')?.textContent)).toEqual(['You18 GB', 'Jonas1.5 GB', 'Priya1.5 GB', 'Short1.2 GB'])
  expect(segItems().at(-1)).toHaveClass('segs__i', 'segs__i--free')
  expect(segItems()[0]).toHaveClass(`t${threadOf(HARBOUR.modelId)}`)
  expect(segItems()[0].style.flex).toBe('18 1 0px')

  // The table reads in the same order, and a Layers column would say what nothing holds.
  expect(screen.getAllByRole('rowheader').map((th) => th.querySelector('.who__n')?.textContent)).toEqual(['Mira Lindqvist You Owner', 'Jonas Weber', 'Priya Nair'])
  expect(columns()).toEqual(['Member', 'Machine', 'Gives', 'Status', 'Actions'])
  expect(rowOf(/^Jonas Weber/).cells[2]).toHaveTextContent('1.5 GB80% of the GPU')
})

it('owner, full and short: "Raise the cap, decline small offers or remove a small giver."', () => {
  shortLoom('owner')
  expect(within(memoryCard()).getByText(`${EVERY_SEAT} Raise the cap, decline small offers or remove a small giver.`)).toHaveClass('hint')
  const raise = within(memoryCard()).getByRole('link', { name: 'Raise the cap' })
  expect(raise).toHaveAttribute('href', `#loom/${HARBOUR.id}/settings`)
  expect(raise).toHaveClass('btn', 'btn--line')
})

it('member, full and short: "It starts as soon as the memory is there.", no Raise the cap', () => {
  shortLoom('member')
  expect(within(memoryCard()).getByText(`${EVERY_SEAT} It starts as soon as the memory is there.`)).toHaveClass('hint')
  expect(screen.queryByText('Raise the cap', { exact: false })).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Raise the cap' })).not.toBeInTheDocument()
})

it('no "Give more"', () => {
  for (const role of ['owner', 'member'] as const) {
    shortLoom(role)
    expect(screen.queryByText(/give more/i)).not.toBeInTheDocument()
    expect(within(memoryCard()).queryByRole('link', { name: /machine/i })).not.toBeInTheDocument()
    cleanup()
  }
})

it('short with a free seat: no talk of full seats, and no Raise the cap for anyone', () => {
  const open: Loom = { ...HARBOUR, cap: 4 }
  for (const role of ['owner', 'member'] as const) {
    shortLoom(role, { loom: open })
    expect(within(memoryCard()).getByText('It’s still 1.2 GB short. It starts as soon as the memory is there.')).toHaveClass('hint')
    expect(screen.getByText('Waiting for 1.2 GB')).toBeInTheDocument()
    expect(ring('Seats').value).toBe('75%')
    expect(screen.queryByRole('link', { name: 'Raise the cap' })).not.toBeInTheDocument()
    cleanup()
  }
})

it('closed loom reads no "Waiting for" and no Raise the cap', async () => {
  const closed: Loom = { ...HARBOUR, status: 'closed' }
  const { user } = shortLoom('owner', { loom: closed })
  expect(screen.queryByText(/Waiting for/)).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Raise the cap' })).not.toBeInTheDocument()
  expect(screen.queryByRole('heading', { level: 2, name: 'Memory given' })).not.toBeInTheDocument()
  expect(document.querySelector('.segs')).toBeNull()
  expect(ringLabels()).toEqual(['Seats'])
  expect(screen.queryByText(/^Needs /)).not.toBeInTheDocument()
  expect(screen.queryByText(/GB more/)).not.toBeInTheDocument()
  expect(rowOf(/^Jonas Weber/).cells[4]).toHaveTextContent(/^Idle$/)
  await user.click(screen.getByRole('button', { name: 'Remove Jonas Weber' }))
  expect(confirmBox()).not.toHaveTextContent('That leaves')
})

it('row hint "Needs 1.2 GB more", online shortfall "Needs 4 GB more online"', () => {
  shortLoom('owner')
  const hint = within(rowOf(/^Jonas Weber/).cells[3]).getByText('Needs 1.2 GB more')
  expect(hint).toHaveClass('hint')
  expect(within(rowOf(/^Jonas Weber/).cells[3]).getByText('Idle')).toHaveClass('pill', 'pill--waiting')
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('IdleNeeds 1.2 GB more')
  cleanup()

  // 22.2 GB given, 18.2 GB of it online.
  shortLoom('owner', {
    members: [giving(HARBOUR_OWNER, 16.2), giving(WEBER, 2), giving(NAIR, 4)],
    presence: { [MY_MACHINE]: presence(ME, 'serving', [0, 40]), 'm-jonas': presence('u-jonas', 'idle') },
  })
  expect(rowOf(/^Jonas Weber/).cells[3]).toHaveTextContent('IdleNeeds 4 GB more online')
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('IdleNeeds 4 GB more online')
  expect(rowOf(/^Priya Nair/).cells[3]).toHaveTextContent(/^Offline$/)
  // Nothing is missing from what's given, so there's no Short segment; the wait is for the machines.
  expect(within(memoryCard()).getByText('Waiting for 4 GB')).toHaveClass('pill--waiting')
  expect(segItems().map((s) => s.querySelector('b')?.textContent)).toEqual(['You', 'Priya', 'Jonas'])
  expect(within(memoryCard()).getByText('Enough is given, but the machines online are 4 GB short. It starts as soon as they’re back.')).toHaveClass('hint')
  expect(screen.queryByRole('link', { name: 'Raise the cap' })).not.toBeInTheDocument()
})

it('offline dims the segment', () => {
  const barOf = (label: string) => segItems().find((s) => s.querySelector('b')?.textContent === label)?.querySelector<HTMLElement>('.segs__bar')
  shortLoom('owner', { presence: { [MY_MACHINE]: presence(ME, 'idle'), 'm-jonas': presence('u-jonas', 'idle') } })
  expect(barOf('Priya')?.style.opacity).toBe('0.5')
  expect(barOf('Jonas')?.style.opacity).toBe('')
  expect(barOf('You')?.style.opacity).toBe('')
  cleanup()

  // Paused and downloading don't count online either.
  shortLoom('owner', { presence: { [MY_MACHINE]: presence(ME, 'idle'), 'm-jonas': presence('u-jonas', 'paused'), 'm-priya': presence('u-priya', 'downloading') } })
  expect(barOf('Jonas')?.style.opacity).toBe('0.5')
  expect(barOf('Priya')?.style.opacity).toBe('0.5')
})

it('a live snapshot isn’t needed to read Short: while presence is refused nobody dims, and nobody reads Needs online', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  shortLoom('owner')
  refusePresence()
  expect(screen.getByText('Waiting for 1.2 GB')).toBeInTheDocument()
  for (const bar of document.querySelectorAll<HTMLElement>('.segs__bar')) expect(bar.style.opacity).toBe('')
  expect(rowOf(/^Jonas Weber/).cells[3]).toHaveTextContent(/^Unknown$/)
})

it('a giver from before amounts counts what presence says, and one nobody knows keeps a name and no number', () => {
  shortLoom('owner', { members: [giving(HARBOUR_OWNER, 18), WEBER, NAIR], presence: { ...SHORT_ONLINE, 'm-jonas': { ...presence('u-jonas', 'idle'), givenMemoryGB: 1.5 }, 'm-priya': presence('u-priya', 'paused') } })
  // Priya's presence still carries an amount: hers counts as given, not as online.
  expect(segItems().map((s) => s.querySelector('.segs__cap')?.textContent)).toEqual(['You18 GB', 'Priya12 GB', 'Jonas1.5 GB'])
  cleanup()

  shortLoom('owner', { members: [giving(HARBOUR_OWNER, 18), WEBER], presence: { [MY_MACHINE]: presence(ME, 'idle') } })
  expect(segItems().map((s) => s.querySelector('.segs__cap')?.textContent)).toEqual(['You18 GB', 'Jonas', 'Short4.2 GB'])
  expect(screen.getByRole('img', { name: '18 of 22.2 GB given: you 18 GB, Jonas, 4.2 GB short' })).toBeInTheDocument()
})

it('memory tile says nothing before the first members snapshot', () => {
  setup({ loom: lanPublic, membersPending: true, presence: PLACED })
  expect(tileNumber('Memory given')).toHaveTextContent('–/38 GB')
  pushMembers(COVERED)
  expect(tileNumber('Memory given')).toHaveTextContent('38/38 GB')
})

it('internet overview shows request shares from usage', () => {
  setup({ usage: [usage(ME, 10), usage(OWNER, 30)], presence: { 'm-nvidia': presence(OWNER, 'serving') } })

  expect(screen.getByRole('heading', { level: 2, name: 'Request share today' }).closest('section')).toHaveClass('card', 'card--night')
  const share = screen.getByRole('img', { name: `${SMALL} requests today by machine: Sofia 75%, You 25%` })
  expect(share).toHaveClass('bars')
  const [first, second] = bars()
  expect(barText(first)).toEqual(['75', 'Sofia'])
  expect(first.querySelector('i')?.style.height).toBe('140px')
  expect(first).not.toHaveClass('on')
  expect(barText(second)).toEqual(['25', 'You'])
  expect(second.querySelector('i')?.style.height).toBe('52px')
  expect(second).toHaveClass('on')
  expect(screen.getByRole('button', { name: 'About the request share' }))
    .toHaveAccessibleDescription('Every machine holds the full model. The loom shares requests between them.')
  expect(tileNumber('Requests')).toHaveTextContent(/^40$/)

  expect(columns()).toEqual(['Member', 'Machine', 'Requests', 'Status'])
  expect(rowOf(/^Sofia Marchetti/).cells[2]).toHaveTextContent('Full copy75%')
  expect(rowOf(/^Sofia Marchetti/).cells[3]).toHaveTextContent(/^Serving$/)
  expect(rowOf(/^Mira Lindqvist/).cells[2]).toHaveTextContent('Full copy25%')
  expect(rowOf(/^Sofia Marchetti/).cells[1]).toHaveTextContent('NVIDIA GeForce RTX 4090')
  expect(rowOf(/^Mira Lindqvist/).cells[1]).toHaveTextContent('Apple M3 Pro, 36 GB')

  pushUsage([])
  expect(screen.getByText('Shares show once requests come in.')).toBeInTheDocument()
  expect(document.querySelector('.bars')).toBeNull()
  expect(tileNumber('Requests')).toHaveTextContent(/^0$/)
  // Still serving: a share of nothing yet.
  expect(rowOf(/^Sofia Marchetti/).cells[2]).toHaveTextContent('Full copy0%')
  expect(rowOf(/^Mira Lindqvist/).cells[2]).toHaveTextContent(/^Full copy$/)
})

const bars = () => [...document.querySelectorAll<HTMLElement>('.bars .bar1')]
const barText = (bar: HTMLElement) => [bar.querySelector('b')?.textContent, bar.querySelector('span')?.textContent]
const PAUSED_CONFIG = { memoryGB: 7.3, gpuCapPct: 80, runWhen: 'always' as const, paused: true, updatedAt: Timestamp.now() }

it('shares exclude removed members', () => {
  setup({ usage: [usage(ME, 10), usage(OWNER, 30), usage('u-gone', 60)], presence: othersServe })

  // The bars, the table and the ring all read 10 of 40, not 10 of 100.
  expect(screen.getByRole('img', { name: `${SMALL} requests today by machine: Sofia 75%, You 25%` })).toHaveClass('bars')
  expect(bars().map(barText)).toEqual([['75', 'Sofia'], ['25', 'You']])
  expect(rowOf(/^Sofia Marchetti/).cells[2]).toHaveTextContent('Full copy75%')
  expect(rowOf(/^Mira Lindqvist/).cells[2]).toHaveTextContent('Full copy25%')
  expect(ring('Your share')).toMatchObject({ value: '25%', dash: '18.8 100' })
  expect(tileNumber('Requests')).toHaveTextContent(/^40$/)

  // Removed mid-view: the rest close up.
  pushMembers([members[1]])
  expect(bars().map(barText)).toEqual([['100', 'You']])
  expect(ring('Your share').value).toBe('100%')
  expect(tileNumber('Requests')).toHaveTextContent(/^10$/)
})

it('Your share counts everyone until the first members snapshot: no list isn’t an empty one', () => {
  setup({ membersPending: true, usage: [usage(ME, 8), usage(OWNER, 92)] })
  expect(ring('Your share').value).toBe('8%')
  pushMembers([members[1]])
  expect(ring('Your share').value).toBe('100%')
})

it('You always shows', () => {
  // Nothing served here yet: You still has a bar, and a member with nothing served and no "you" doesn't.
  setup({ members: [members[0], members[1], JONAS], usage: [usage(OWNER, 30)], presence: othersServe })
  expect(screen.getByRole('img', { name: `${SMALL} requests today by machine: Sofia 100%, You 0%` })).toBeInTheDocument()
  expect(bars().map(barText)).toEqual([['100', 'Sofia'], ['0', 'You']])
  expect(bars().map((b) => b.classList.contains('on'))).toEqual([false, true])
  cleanup()

  // Fourteen with something served, You the smallest: twelve bars and Others, with You kept.
  const many = Array.from({ length: 13 }, (_, i): Member => ({ ...members[0], uid: `u-${i}`, role: 'member', displayName: `Person${i} Test`, machineId: `m-${i}` }))
  setup({ members: [...many, members[1]], usage: [...many.map((m, i) => usage(m.uid, 100 - i)), usage(ME, 1)] })
  expect(bars()).toHaveLength(13)
  const labels = bars().map((b) => b.querySelector('span')?.textContent)
  expect(labels.slice(-2)).toEqual(['You', 'Others'])
  expect(bars().filter((b) => b.classList.contains('on')).map((b) => b.querySelector('span')?.textContent)).toEqual(['You'])
})

it('Requests column "Full copy" and "20%"', () => {
  setup({
    members: [members[0], members[1], JONAS], usage: [usage(ME, 20), usage(OWNER, 80)],
    presence: { 'm-nvidia': presence(OWNER, 'serving'), [MY_MACHINE]: presence(ME, 'paused'), 'm-jonas': presence('u-jonas', 'downloading') },
  })
  expect(columns()).toEqual(['Member', 'Machine', 'Requests', 'Status'])
  const cell = rowOf(/^Mira Lindqvist/).cells[2]
  expect(cell).toHaveTextContent('Full copy20%')
  expect(within(cell).getByText('20%').tagName).toBe('SMALL')
  // Nothing served, not serving: plain, with no share.
  expect(rowOf(/^Jonas Berg/).cells[2]).toHaveTextContent(/^Full copy$/)
  expect(rowOf(/^Jonas Berg/).cells[2].querySelector('small')).toBeNull()
  expect(within(rowOf(/^Jonas Berg/).cells[3]).getByText('Downloading')).toHaveClass('pill', 'pill--downloading')
  expect(within(rowOf(/^Mira Lindqvist/).cells[3]).getByText('Paused')).toHaveClass('pill', 'pill--paused')
})

it('tile "Per machine" shows model memory', () => {
  setup()
  expect(within(tile('Per machine')).getByRole('heading', { name: `Per machine ${SMALL}` })).toBeInTheDocument()
  // `qwen3-8b-q4km` is 5 GB on disk; a full copy holds 7.3 GB of memory.
  expect(tileNumber('Per machine')).toHaveTextContent(/^7\.3 GB$/)
  expect(tileNumber('Per machine')?.querySelector('small')).toHaveTextContent('GB')
  expect(document.querySelector('.dash .tiles.tiles--2')).toBeInTheDocument()
  expect(screen.queryByText('Memory given', { selector: '.tile h3 span' })).not.toBeInTheDocument()
})

it('copies tiles: requests, members, this machine', () => {
  const lab: Loom = { ...internetPublic, cap: 12, memberCount: 11 }
  setup({ loom: lab, mine: [myLoom(lab, 'member', runtime(ID, 'serving'))], usage: [usage(ME, 846), usage(OWNER, 10_390)] })
  expect(within(tile('Requests')).getByRole('heading', { name: 'Requests today' })).toBeInTheDocument()
  expect(tileNumber('Requests')).toHaveTextContent(/^11,236$/)
  expect(within(tile('Members')).getByRole('heading', { name: 'Members of 12' })).toBeInTheDocument()
  expect(tileNumber('Members')).toHaveTextContent('11/12')
  expect(within(tile('This machine')).getByRole('heading', { name: 'This machine 846 served today' })).toBeInTheDocument()
  expect(within(tile('This machine')).getByText('Serving')).toHaveClass('pill', 'pill--serving')
  expect(tile('This machine').querySelector('.tile__stack')).toBeInTheDocument()
})

it('paused tile links "Change in This machine"', () => {
  const mine = [{ ...myLoom(internetPublic, 'member', runtime(ID, 'paused')), config: PAUSED_CONFIG }]
  const { update } = setup({ mine })
  const link = within(tile('This machine')).getByRole('link', { name: 'Change in This machine' })
  expect(link).toHaveAttribute('href', '#machine')
  expect(link).toHaveClass('link')
  expect(within(tile('This machine')).getByText('Paused')).toHaveClass('pill', 'pill--paused')

  // A reason from the core is still a pause: When to run is on This machine too.
  update([{ ...myLoom(internetPublic, 'member', { ...runtime(ID, 'paused'), error: 'On battery' }) }])
  expect(within(tile('This machine')).getByRole('link', { name: 'Change in This machine' })).toBeInTheDocument()

  // Running, or waiting for room, has nothing to change there.
  update([myLoom(internetPublic, 'member', runtime(ID, 'serving'))])
  expect(within(tile('This machine')).queryByRole('link')).not.toBeInTheDocument()
  update([myLoom(internetPublic, 'member', { ...runtime(ID, 'paused'), error: WAITS_FOR_ROOM })])
  expect(within(tile('This machine')).getByText('Waiting')).toBeInTheDocument()
  expect(within(tile('This machine')).queryByRole('link')).not.toBeInTheDocument()
})

it('bars draw the artboard’s own heights', () => {
  const shares = [['Kenji', 20], ['Omar', 18], ['Daniel', 16], ['Hana', 14], ['Aoife', 11], ['You', 8], ['Lucas', 6], ['Chen', 4], ['Ingrid', 3], ['Rafael', 2]] as const
  const { container } = render(<Bars items={shares.map(([label, pct]) => ({ key: label, label, pct, on: label === 'You' }))} ariaLabel="Shares" />)
  const drawn = [...container.querySelectorAll<HTMLElement>('.bar1')]
  expect(drawn.map((b) => b.querySelector('i')?.style.height)).toEqual(['140px', '127px', '114px', '100px', '81px', '61px', '48px', '34px', '28px', '21px'])
  expect(drawn[5]).toHaveClass('bar1', 'on')
  // A name can be cut short when thirteen bars share the card.
  expect(within(drawn[2]).getByText('Daniel')).toHaveAttribute('title', 'Daniel')
  expect(drawn[0]).not.toHaveClass('on')
  expect(screen.getByRole('img', { name: 'Shares' })).toHaveClass('bars')
  cleanup()

  // Every share 0: the shortest bar, never NaNpx.
  const empty = render(<Bars items={[{ key: 'you', label: 'You', pct: 0, on: true }]} ariaLabel="None" />)
  expect(empty.container.querySelector<HTMLElement>('.bar1 i')?.style.height).toBe('8px')
})

it('owner removes a member once on a double click', async () => {
  const write = deferred()
  vi.mocked(removeMember).mockReturnValue(write.promise)
  const { user } = setup({ uid: OWNER, mine: [myLoom(internetPublic, 'owner')] })

  expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument()
  const buttons = screen.getAllByRole('button', { name: /^Remove/ })
  expect(buttons).toHaveLength(1)
  const remove = screen.getByRole('button', { name: 'Remove Mira Lindqvist' })
  expect(remove).toHaveClass('btn', 'btn--line', 'btn--s')
  expect(remove).not.toHaveClass('btn--glass')
  await user.click(remove)
  await user.dblClick(within(confirmBox()).getByRole('button', { name: 'Remove' }))
  expect(removeMember).toHaveBeenCalledExactlyOnceWith(ID, ME)
  expect(remove).toBeDisabled()

  await act(async () => write.resolve())
  expect(announce).toHaveBeenCalledWith('Removed Mira Lindqvist')
  expect(remove).toBeEnabled()
  expect(document.querySelector('.confirm')).toBeNull()

  // A failed removal leaves the confirm open, to try again.
  vi.mocked(removeMember).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(remove)
  await user.click(within(confirmBox()).getByRole('button', { name: 'Remove' }))
  expect(announce).toHaveBeenLastCalledWith('Couldn’t remove Mira Lindqvist. Try again.')
  expect(remove).toBeEnabled()
  expect(within(confirmBox()).getByRole('button', { name: 'Remove' })).toBeEnabled()
})

it('removal needs confirm: "Remove Jonas Weber? Their machine stops serving this loom."', async () => {
  vi.mocked(removeMember).mockResolvedValue(undefined)
  const { user } = shortLoom('owner')
  const open = screen.getByRole('button', { name: 'Remove Jonas Weber' })
  expect(open).toHaveAttribute('aria-expanded', 'false')
  expect(document.querySelector('.confirm')).toBeNull()

  await user.click(open)
  expect(removeMember).not.toHaveBeenCalled()
  expect(open).toHaveAttribute('aria-expanded', 'true')
  expect(open).toHaveAttribute('aria-controls', confirmBox().id)
  expect(confirmBox()).toHaveTextContent(/^Remove Jonas Weber\? Their machine stops serving this loom\./)
  expect(within(confirmBox()).getByRole('button', { name: 'Keep' })).toHaveClass('btn', 'btn--line', 'btn--s')
  const confirmed = within(confirmBox()).getByRole('button', { name: 'Remove' })
  expect(confirmed).toHaveClass('btn', 'btn--ink', 'btn--s')

  await user.click(confirmed)
  expect(removeMember).toHaveBeenCalledExactlyOnceWith(HARBOUR.id, 'u-jonas')
  expect(announce).toHaveBeenCalledWith('Removed Jonas Weber')
  expect(document.querySelector('.confirm')).toBeNull()
  // The row goes with the write: the focus stays in the table rather than falling to the page.
  expect(document.querySelector('.tblw')).toHaveFocus()
})

it('one confirm at a time: a second Remove moves it, and clicking the same one closes it', async () => {
  const { user } = shortLoom('owner')
  await user.click(screen.getByRole('button', { name: 'Remove Jonas Weber' }))
  await user.click(screen.getByRole('button', { name: 'Remove Priya Nair' }))
  expect(document.querySelectorAll('.confirm')).toHaveLength(1)
  expect(confirmBox()).toHaveTextContent(/^Remove Priya Nair\?/)
  expect(screen.getByRole('button', { name: 'Remove Jonas Weber' })).toHaveAttribute('aria-expanded', 'false')
  await user.click(screen.getByRole('button', { name: 'Remove Priya Nair' }))
  expect(document.querySelector('.confirm')).toBeNull()
  expect(removeMember).not.toHaveBeenCalled()
})

it('confirm adds "That leaves it 1.2 GB short." when true', async () => {
  // 22.2 of 22.2 GB: not short yet.
  const exact = [giving(HARBOUR_OWNER, 18), giving(WEBER, 1.2), giving(NAIR, 3)]
  const { user } = shortLoom('owner', { members: exact })
  await user.click(screen.getByRole('button', { name: 'Remove Jonas Weber' }))
  expect(confirmBox()).toHaveTextContent('Remove Jonas Weber? Their machine stops serving this loom. That leaves it 1.2 GB short.')
  await user.click(screen.getByRole('button', { name: 'Remove Priya Nair' }))
  expect(confirmBox()).toHaveTextContent('That leaves it 3 GB short.')
  cleanup()

  // Already short: what it leaves, not what it was.
  const already = shortLoom('owner')
  await already.user.click(screen.getByRole('button', { name: 'Remove Jonas Weber' }))
  expect(confirmBox()).toHaveTextContent('That leaves it 2.7 GB short.')
  cleanup()

  // Enough left, whoever goes.
  const spare = shortLoom('owner', { members: [giving(HARBOUR_OWNER, 24), giving(WEBER, 1.2), giving(NAIR, 3)] })
  await spare.user.click(screen.getByRole('button', { name: 'Remove Jonas Weber' }))
  expect(confirmBox()).not.toHaveTextContent('That leaves')
  cleanup()

  // Copies pool nothing.
  const copies = setup({ uid: OWNER, mine: [myLoom(internetPublic, 'owner')] })
  await copies.user.click(screen.getByRole('button', { name: 'Remove Mira Lindqvist' }))
  expect(confirmBox()).not.toHaveTextContent('That leaves')
})

it('Keep closes without removing', async () => {
  const { user } = shortLoom('owner')
  const open = screen.getByRole('button', { name: 'Remove Jonas Weber' })
  await user.click(open)
  await user.click(within(confirmBox()).getByRole('button', { name: 'Keep' }))
  expect(document.querySelector('.confirm')).toBeNull()
  expect(open).toHaveAttribute('aria-expanded', 'false')
  expect(open).not.toHaveAttribute('aria-controls')
  expect(open).toHaveFocus()
  expect(removeMember).not.toHaveBeenCalled()
})

it('member leaves after confirming', async () => {
  const write = deferred()
  vi.mocked(leaveLoom).mockReturnValue(write.promise)
  const { user, update } = setup()
  const open = screen.getByRole('button', { name: 'Leave loom' })
  expect(open).toHaveClass('btn', 'btn--danger')
  expect(open).not.toHaveClass('btn--glass')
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

it('Local API on card--night: Endpoint, Model, API key, curl', async () => {
  setup({ tab: 'use' })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  const card = screen.getByRole('region', { name: 'Local API' })
  expect(card).toHaveClass('card', 'card--night', 'on-dark', 'form')
  expect(within(card).getByRole('heading', { level: 2, name: 'Local API' })).toHaveClass('h')
  expect(within(card).getByRole('button', { name: 'About the local API' })).toHaveAccessibleDescription('OpenAI-compatible. Listens on this machine; requests go to the loom.')
  expect(within(card).getByRole('button', { name: 'About the API key' })).toHaveAccessibleDescription('Lets apps on this machine use your looms. Keep it private.')
  for (const name of ['Endpoint', 'Model', 'API key']) {
    const input = within(card).getByRole('textbox', { name })
    expect(input).toHaveClass('input', 'input--dark', 'mono')
    expect(input.parentElement).toHaveClass('copyf')
  }
  expect(within(card).getByRole('button', { name: 'Show API key' })).toHaveClass('btn', 'btn--s', 'btn--glass')
  for (const what of ['endpoint', 'model name', 'API key', 'curl command']) {
    expect(within(card).getByRole('button', { name: `Copy ${what}` })).toHaveClass('btn--s', 'btn--glass')
  }
  expect(within(card).getByLabelText('curl')).toHaveClass('code')
})

it('composer placeholder "Message Qwen3 32B"', async () => {
  setup({ loom: lanPublic, mine: [myLoom(lanPublic, 'member')], tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  const input = screen.getByRole('textbox', { name: 'Message Qwen3 32B' })
  expect(input).toHaveAttribute('placeholder', 'Message Qwen3 32B')
  // The composer draws the box: .input would put a second one inside it.
  expect(input).not.toHaveClass('input')
  expect(input.closest('form')).toHaveClass('composer')
  expect(screen.getByRole('button', { name: 'Send' })).toHaveClass('btn', 'btn--ink', 'btn--s')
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

it('bubbles use msg--you and msg--model', async () => {
  const s = chatStream()
  stubFetch(s.response)
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  // The dot beside the model's name draws in the card's thread.
  const chat = screen.getByRole('region', { name: `Try ${SMALL}` })
  expect(chat).toHaveClass('card', 'chat', `t${threadOf(internetPublic.modelId)}`)
  expect(within(chat).getByText(SMALL)).toHaveClass('mchip')
  await user.type(chatInput(), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await s.push(sseDelta('Hi') + SSE_DONE)
  await s.close()
  await screen.findByRole('button', { name: 'Send' })

  const [mine, reply] = within(chatLog()).getAllByRole('listitem')
  expect(mine).toHaveClass('msg', 'msg--you')
  expect(mine.querySelector('.msg__who')).toHaveTextContent(/^You$/)
  expect(within(mine).getByText('Hello')).toHaveClass('bubble')
  expect(reply).toHaveClass('msg', 'msg--model')
  expect(reply.querySelector('.msg__who')).toHaveTextContent(SMALL)
  expect(reply.querySelector('.msg__who i')).toBeInTheDocument()
  expect(within(reply).getByText('Hi')).toHaveClass('bubble')
})

it('"Reading the chat, N%" and "Thinking" still show', async () => {
  const stream = chatStream()
  stubFetch(stream.response)
  const { user } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  await user.type(chatInput(), 'Hello')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  await stream.push(sseProgress(1, 3))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Reading the chat, 33%$/))
  const status = screen.getByRole('status')
  expect(status).toHaveClass('typing__label')
  expect(status.closest('.bubble')).toHaveClass('typing')
  expect(status.closest('li')).toHaveClass('msg--model')
  // More than the total reads as all of it.
  await stream.push(sseProgress(5, 3))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Reading the chat, 100%$/))
  await stream.push(sseThought('Let me see.'))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Thinking$/))

  await stream.push(SSE_DONE)
  await stream.close()
  await screen.findByRole('button', { name: 'Send' })
})

it('the Thinking switch is on by default on a copies loom and off on a split internet loom', async () => {
  const { unmount } = setup({ tab: 'use', presence: othersServe })
  await screen.findByRole('textbox', { name: 'Endpoint' })
  // The redesign's switch: the track follows the input.
  const sw = screen.getByRole('switch', { name: 'Thinking' })
  expect(sw.closest('label')).toHaveClass('sw')
  expect(sw.nextElementSibling).toHaveClass('sw__t')
  expect(sw).toBeChecked()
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
  expect(msg).toHaveClass('hint', 'hint--warn')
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
