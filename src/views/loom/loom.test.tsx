import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { subscribeLoom } from '../../data/looms'
import { leaveLoom, removeMember, subscribeMembers } from '../../data/members'
import { subscribePresence } from '../../data/presence'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import type { Loom, Member, Presence, RuntimeStatus, UsageDoc } from '../../data/types'
import { clearMocks, mockCommands, sampleEndpoint, sampleIdentity } from '../../ipc/mocks'
import { go } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { internetPublic, lanPublic, members, models } from '../common/fixtures'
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
})

let pushPresence: (p: Record<string, Presence>) => void = () => {}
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
  members?: Member[]; presence?: Record<string, Presence>; usage?: UsageDoc[]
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
  vi.mocked(subscribePresence).mockImplementation((_id, cb) => {
    presenceListeners.add(cb)
    cb(o.presence ?? {})
    return () => presenceListeners.delete(cb)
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

const tabs = () => screen.getByRole('group', { name: 'Loom sections' })
const tabNames = () => within(tabs()).getAllByRole('button').map((b) => b.textContent)
const rowOf = (name: RegExp) => screen.getByRole('rowheader', { name }).closest('tr') as HTMLTableRowElement
const segments = (name: string) => [...screen.getByRole('img', { name }).querySelectorAll<HTMLElement>('.segs__item')]
const stat = (label: string) => screen.getByText(label, { selector: '.stats dt' }).nextElementSibling?.textContent

beforeEach(() => {
  mockCommands()
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.clearAllMocks()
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
  expect(within(head).getByText('placeholder · 5.4 GB')).toBeInTheDocument()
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
  expect(stat('Model')).toBe('24 GB')
  expect(screen.queryByText('Per machine')).not.toBeInTheDocument()

  // Layer holders first, by their first layer; 24 GB over 64 layers.
  expect(screen.getByRole('columnheader', { name: 'Layers' })).toBeInTheDocument()
  const rows = screen.getAllByRole('rowheader').map((th) => th.textContent)
  expect(rows).toEqual(['Lena VogelOwner', 'Mira LindqvistYou', 'Jonas Berg'])
  expect(rowOf(/^Lena Vogel/).cells[3]).toHaveTextContent('0–3915 GB')
  expect(rowOf(/^Lena Vogel/).cells[1]).toHaveTextContent(/^$/)
  expect(rowOf(/^Mira Lindqvist/)).toHaveClass('is-you')
  expect(rowOf(/^Mira Lindqvist/).cells[3]).toHaveTextContent('40–639 GB')
  expect(rowOf(/^Mira Lindqvist/).cells[4]).toHaveTextContent('Loading')
  expect(within(rowOf(/^Jonas Berg/).cells[3]).getByText('none')).toHaveClass('muted')
  expect(rowOf(/^Jonas Berg/).cells[1]).toHaveTextContent('Hamburg')
  expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent('Offline')

  pushPresence({})
  expect(screen.getByText('Starts at about 30 GB across the loom.')).toBeInTheDocument()
  expect(screen.getByText('64 layers · 0 machines')).toBeInTheDocument()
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
  expect(stat('Per machine')).toBe('5.4 GB')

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
  const confirm = screen.getByText('Your machine stops serving Translators’ Guild.').closest('.confirm') as HTMLElement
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
  const confirm2 = screen.getByText('Your machine stops serving Translators’ Guild.').closest('.confirm') as HTMLElement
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
