import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { threadOf } from '../../components/art'
import { withdrawJoinRequest } from '../../data/requests'
import type { JoinRequest, Loom, Member, ModelConfig, RuntimeStatus, UsageDoc } from '../../data/types'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import { sampleIdentity } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { fullLoom, internetPublic, lanPublic, members, models, privateLoom, requests, splitPublic } from '../common/fixtures'
import { LoomsContext, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { renderView } from '../common/test-utils'
import { MyLooms } from './MyLooms'

vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/requests', () => ({ withdrawJoinRequest: vi.fn() }))
vi.mock('../../data/usage', async (importOriginal) => ({
  usageDay: (await importOriginal<typeof import('../../data/usage')>()).usageDay,
  subscribeUsageForDay: vi.fn(),
}))

const UID = 'u-mira'
const SMALL = models[0]
const LARGE = models[1]

const config = (memoryGB: number, paused = false): ModelConfig => ({
  memoryGB, gpuCapPct: 80, runWhen: 'always', paused, updatedAt: Timestamp.fromMillis(0),
})
const runtime = (loomId: string, state: RuntimeStatus['looms'][number]['state'], o: Partial<RuntimeStatus['looms'][number]> = {}): RuntimeStatus['looms'][number] => ({
  loomId, state, load: 0, layers: null, isHead: false, error: null,
  usage: { day: usageDay(new Date()), requestsServed: 0, tokensServed: 0, requestsMade: 0 }, ...o,
})
const my = (loom: Loom, role: MyLoom['role'], o: Partial<MyLoom> = {}): MyLoom => ({
  loom, role, model: loom.modelId === LARGE.id ? LARGE : SMALL, config: null, member: null, runtime: null, ...o,
})
/** This person's member doc, on this machine. */
const here = (o: Partial<Member> = {}): Member => ({ ...members[1], ...o })
const usage = (uid: string, requestsServed: number): UsageDoc => ({
  uid, day: usageDay(new Date()), requestsServed, tokensServed: requestsServed * 100, requestsMade: 0, updatedAt: Timestamp.fromMillis(0),
})
const asked = (loom: Loom, o: Partial<JoinRequest> = {}): JoinRequest => ({ ...requests[0], loomId: loom.id, ownerUid: loom.ownerUid, ...o })
const minutesAgo = (n: number) => Timestamp.fromMillis(Date.now() - n * 60_000)

/** `subscribeUsageForDay` calls back at once with the loom's docs in `byLoom` (none when it has no entry). */
function usageIs(byLoom: Record<string, UsageDoc[]>) {
  vi.mocked(subscribeUsageForDay).mockImplementation((loomId, _day, cb) => {
    cb(byLoom[loomId] ?? [])
    return () => {}
  })
}

const row = (name: string) => screen.getByRole('heading', { level: 3, name }).closest('article') as HTMLElement
const rowNames = () => [...document.querySelectorAll('.lrow h3')].map((h) => h.textContent)
const cell = (r: HTMLElement, label: string) => within(r).getByText(label, { selector: '.lrow__k' }).parentElement as HTMLElement
const tile = (label: string) => screen.getByText(label, { selector: '.tile h3 span' }).closest('.tile') as HTMLElement
const tileValue = (label: string) => tile(label).querySelector('.dn')
const meshes = () => [...document.querySelectorAll<HTMLElement>('.mesh')]
const waitingCard = (loomName: string) => screen.getByRole('heading', { level: 2, name: `Waiting for you ${loomName}` }).closest('.card') as HTMLElement

beforeEach(() => {
  vi.mocked(useSession).mockReturnValue({ user: { uid: UID } as User, displayName: 'Mira Lindqvist', identity: sampleIdentity })
  usageIs({})
})
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  history.replaceState(null, '', '#')
})

describe('MyLooms', () => {
  it('orders owned first and shows Owner/Member tags', async () => {
    const closed: Loom = { ...privateLoom, status: 'closed' }
    usageIs({
      [internetPublic.id]: [usage(UID, 1200), usage('u-sofia', 400)],
      [lanPublic.id]: [usage(UID, 30)],
    })
    const { user } = renderView(<MyLooms />, {
      looms: { mine: [my(internetPublic, 'member'), my(closed, 'member'), my(lanPublic, 'owner')] },
    })
    const h1 = screen.getByRole('heading', { level: 1, name: 'My looms' })
    expect(within(h1).getByText('looms')).toHaveClass('dim')
    expect(h1.querySelector('br')).toBeNull()   // one line, as on the artboard
    expect(rowNames()).toEqual(['Kreuzberg Flatshare', 'Translators’ Guild', 'Saturday Robotics Club'])

    const owned = row('Kreuzberg Flatshare')
    expect(within(owned).getByText('Owner')).toHaveClass('tag', 'tag--owner')
    expect(within(owned).getByText('Local')).toHaveClass('tag')
    expect(within(owned).getByText(LARGE.name, { selector: '.mchip' })).toBeInTheDocument()
    expect(within(owned).queryByText('Member')).toBeNull()
    expect(within(row('Translators’ Guild')).getByText('Member')).not.toHaveClass('tag--owner')
    expect(within(row('Translators’ Guild')).getByText('Internet')).toHaveClass('tag')
    expect(within(row('Translators’ Guild')).queryByText('Closed')).toBeNull()
    expect(within(row('Saturday Robotics Club')).getByText('Closed')).toHaveClass('tag')

    // Served: this user's requestsServed in today's (UTC) usage docs, per loom and summed.
    expect(cell(row('Translators’ Guild'), 'Served')).toHaveTextContent('1,200')
    expect(cell(owned, 'Served')).toHaveTextContent('30')
    expect(cell(row('Saturday Robotics Club'), 'Served')).toHaveTextContent('0')
    expect(subscribeUsageForDay).toHaveBeenCalledWith(internetPublic.id, usageDay(new Date()), expect.any(Function))
    expect(screen.getByText('Served counts today')).toHaveClass('hint')

    await user.click(within(owned).getByRole('link', { name: 'Open Kreuzberg Flatshare' }))
    expect(location.hash).toBe('#loom/LM-F3BA-6PKW')
    await user.click(within(row('Translators’ Guild')).getByRole('link', { name: `Use ${SMALL.name}` }))
    expect(location.hash).toBe('#loom/LM-T4GN-8RVA/use')
  })

  it('tiles Looms, Served, Memory given "24 of 27 GB", Requests', () => {
    usageIs({ [lanPublic.id]: [usage(UID, 312), usage('u-lena', 5000)], [internetPublic.id]: [usage(UID, 846)] })
    renderView(<MyLooms />, {
      looms: {
        mine: [
          my(lanPublic, 'owner', { member: here({ givenMemoryGB: 9 }) }),
          my(internetPublic, 'member', { member: here({ givenMemoryGB: 13.6 }), config: config(13.6, true) }),
          my(splitPublic, 'member', { member: here({ givenMemoryGB: 7 }) }),
          my(privateLoom, 'member', { member: here({ givenMemoryGB: 8 }) }),
        ],
        requestsByLoom: { [lanPublic.id]: [asked(lanPublic), asked(lanPublic, { uid: 'u-emil' })] },
      },
    })
    expect(document.querySelector('.eyebrow')).toHaveTextContent('1 owned 3 joined')

    expect(tile('Looms')).toHaveTextContent('1 owned')
    expect(tileValue('Looms')).toHaveTextContent(/^4$/)
    expect(tile('Served')).toHaveTextContent('today')
    expect(tileValue('Served')).toHaveTextContent(/^1,158$/)
    expect(tile('Memory')).toHaveTextContent('given')
    expect(tileValue('Memory')).toHaveTextContent(/^24 of 27 GB$/)
    expect(tileValue('Memory')).toHaveClass('dn--m')
    expect(tile('Requests')).toHaveTextContent('waiting')
    expect(tileValue('Requests')).toHaveTextContent(/^2$/)
  })

  it('row shows chips, seats, status, Served, Open, Use', async () => {
    usageIs({ [lanPublic.id]: [usage(UID, 312)] })
    const { user } = renderView(<MyLooms />, {
      looms: {
        mine: [my(lanPublic, 'owner', { config: config(9), runtime: runtime(lanPublic.id, 'serving', { layers: [0, 15], isHead: true }) })],
        requestsByLoom: { [lanPublic.id]: [asked(lanPublic)] },
      },
    })
    const r = row('Kreuzberg Flatshare')
    expect(r).toHaveClass('lrow', `t${threadOf(LARGE.id)}`)
    expect(within(r).getByText(LARGE.name, { selector: '.mchip' })).toHaveClass(`t${threadOf(LARGE.id)}`)
    expect(within(r).getByText('Local')).toHaveClass('tag')
    expect(within(r).getByText('Owner')).toHaveClass('tag--owner')
    expect(within(r).getByRole('img', { name: '3 of 6 seats taken' })).toHaveClass('seats')
    expect(within(cell(r, 'This machine')).getByText('Serving')).toHaveClass('pill', 'pill--serving')
    expect(within(cell(r, 'This machine')).getByText(`layers 0–15 of ${LARGE.layers} · head`)).toHaveClass('hint')
    expect(within(cell(r, 'Served')).getByText('312')).toHaveClass('lrow__served')

    expect(within(r).getByRole('link', { name: 'Open Kreuzberg Flatshare' })).toHaveClass('btn', 'btn--line', 'btn--s')
    expect(within(r).getByRole('link', { name: `Use ${LARGE.name}` })).toHaveClass('btn', 'btn--ink', 'btn--s')
    await user.click(within(r).getByRole('link', { name: `Use ${LARGE.name}` }))
    expect(location.hash).toBe('#loom/LM-F3BA-6PKW/use')
  })

  it('an internet split says so on its row', () => {
    renderView(<MyLooms />, { looms: { mine: [my(splitPublic, 'member')] } })
    expect(within(row('Night Owls Inference')).getByText('Internet · Split')).toHaveClass('tag')
  })

  it('shows the requests pill only for owners with pending requests', async () => {
    const second: JoinRequest = { ...requests[0], uid: 'u-jonas', displayName: 'Jonas Berg' }
    const { user } = renderView(<MyLooms />, {
      looms: {
        mine: [my(internetPublic, 'owner'), my(lanPublic, 'owner'), my(fullLoom, 'owner'), my(privateLoom, 'member')],
        requestsByLoom: {
          [internetPublic.id]: [requests[0], second],
          [lanPublic.id]: [{ ...requests[0], loomId: lanPublic.id }],
          [privateLoom.id]: [{ ...requests[0], loomId: privateLoom.id }],
        },
      },
    })
    expect(within(row('Translators’ Guild')).getByRole('link', { name: '2 requests' })).toHaveClass('pillbtn')
    expect(within(row('Indie Game Writers')).queryByRole('link', { name: /request/ })).toBeNull()
    expect(within(row('Saturday Robotics Club')).queryByRole('link', { name: /request/ })).toBeNull()

    await user.click(within(row('Kreuzberg Flatshare')).getByRole('link', { name: '1 request' }))
    expect(location.hash).toBe('#loom/LM-F3BA-6PKW/requests')
  })

  it('This machine status comes from runtime_status and config.paused', () => {
    usageIs({ [privateLoom.id]: [usage(UID, 30), usage('u-tobias', 10)] })
    renderView(<MyLooms />, {
      looms: {
        mine: [
          my(lanPublic, 'member'),
          my(internetPublic, 'member', { config: config(9, true), runtime: runtime(internetPublic.id, 'serving') }),
          my(privateLoom, 'member', { config: config(9), runtime: runtime(privateLoom.id, 'serving') }),
          my(fullLoom, 'member', { config: config(9), runtime: runtime(fullLoom.id, 'downloading') }),
        ],
        progress: { [SMALL.id]: { bytes: 1, total: 2 } },
      },
    })
    const status = (name: string) => cell(row(name), 'This machine')
    expect(status('Kreuzberg Flatshare')).toHaveTextContent('Idle3 of 6 joined')
    expect(within(status('Kreuzberg Flatshare')).getByText('Idle')).toHaveClass('pill', 'pill--waiting')
    expect(within(status('Translators’ Guild')).getByText('Paused')).toHaveClass('pill--paused')
    expect(within(status('Translators’ Guild')).queryByText('Serving')).toBeNull()
    expect(within(status('Saturday Robotics Club')).getByText('Serving')).toHaveClass('pill--serving')
    expect(within(status('Saturday Robotics Club')).getByText('Full copy · 75% of requests')).toBeInTheDocument()
    expect(within(status('Indie Game Writers')).getByText('Downloading 50%')).toHaveClass('pill--downloading')
    expect(status('Indie Game Writers').querySelector('.dprog--light')).not.toBeNull()
    expect(within(status('Indie Game Writers')).getByText('2.5 of 5 GB')).toBeInTheDocument()
  })

  it('memory given sums non-paused looms', () => {
    renderView(<MyLooms />, {
      looms: {
        mine: [
          my(internetPublic, 'owner', { config: config(9), member: here() }),
          my(lanPublic, 'member', { config: config(13.5), member: here() }),
          my(privateLoom, 'member', { config: config(9, true), member: here() }),
          my({ ...fullLoom, status: 'closed' }, 'member', { config: config(9), member: here() }),
          my({ ...internetPublic, id: 'LM-N0CF-6G7X', name: 'No Config Yet' }, 'member', { member: here() }),
        ],
      },
    })
    expect(tileValue('Memory')).toHaveTextContent(/^22.5 of 27 GB$/)
    expect(tileValue('Looms')).toHaveTextContent(/^5$/)
    expect(tile('Looms')).toHaveTextContent('1 owned')
  })

  it('memory given takes the approved amount, skips a membership on another machine, and waits for the probe for its limit', () => {
    const mine = [
      my(internetPublic, 'owner', { config: config(9), member: here({ givenMemoryGB: 12 }) }),
      my(lanPublic, 'member', { config: config(13.5), member: here({ machineId: 'm-other' }) }),
      my(privateLoom, 'member', { config: config(9) }),
    ]
    const { unmount } = renderView(<MyLooms />, { looms: { mine } })
    expect(tileValue('Memory')).toHaveTextContent(/^12 of 27 GB$/)
    unmount()

    renderView(<MyLooms />, { looms: { mine }, machine: { probe: null } })
    expect(tileValue('Memory')).toHaveTextContent(/^12 GB$/)
  })

  it('one Mesh per modelRows(...) row with state downloading, a failed download shows none, none for engine:cuda', () => {
    const classrooms: Loom = { ...privateLoom, id: 'LM-Q7MT-6RGB', name: 'Qwen for Classrooms' }
    const part = { bytes: 3.1e9, total: 5e9 }

    const { unmount } = renderView(<MyLooms />, {
      looms: { mine: [my(classrooms, 'member', { runtime: runtime(classrooms.id, 'downloading') })], progress: { [SMALL.id]: part } },
    })
    expect(meshes()).toHaveLength(1)
    const [mesh] = meshes()
    expect(mesh).toHaveClass(`t${threadOf(SMALL.id)}`)
    expect(within(mesh).getByRole('heading', { level: 2, name: `Downloading ${SMALL.name}` })).toBeInTheDocument()
    expect(mesh.querySelector('.dn')).toHaveTextContent(/^62%$/)
    expect(mesh.querySelector('.dprog')).not.toHaveClass('dprog--light')
    expect(within(mesh).getByText('3.1 of 5 GB · Qwen for Classrooms')).toHaveClass('hint')
    unmount()

    // A split worker reads `serving` while its copy downloads; two models, two cards.
    const both = renderView(<MyLooms />, {
      looms: {
        mine: [
          my(lanPublic, 'member', { runtime: runtime(lanPublic.id, 'serving') }),
          my(classrooms, 'member', { runtime: runtime(classrooms.id, 'downloading') }),
        ],
        progress: { [LARGE.id]: { bytes: LARGE.sizeGB * 5e8, total: LARGE.sizeGB * 1e9 }, [SMALL.id]: part },
      },
    })
    expect(meshes().map((m) => m.querySelector('h2')?.textContent)).toEqual([`Downloading ${LARGE.name}`, `Downloading ${SMALL.name}`])
    expect(meshes()[0].querySelector('.dn')).toHaveTextContent(/^50%$/)
    both.unmount()

    // One model in two looms: one card, naming both.
    const shared = renderView(<MyLooms />, {
      looms: {
        mine: [
          my(classrooms, 'member', { runtime: runtime(classrooms.id, 'downloading') }),
          my(fullLoom, 'member', { runtime: runtime(fullLoom.id, 'downloading') }),
        ],
        progress: { [SMALL.id]: part },
      },
    })
    expect(meshes()).toHaveLength(1)
    expect(within(meshes()[0]).getByText('3.1 of 5 GB · Qwen for Classrooms, Indie Game Writers')).toBeInTheDocument()
    shared.unmount()

    // Before the first progress event: what's on disk, of the catalogue's size.
    const early = renderView(<MyLooms />, {
      looms: {
        mine: [my(classrooms, 'member', { runtime: runtime(classrooms.id, 'downloading') })],
        diskUsage: [{ modelId: SMALL.id, bytes: 1e9, complete: false }],
      },
    })
    expect(meshes()[0].querySelector('.dn')).toHaveTextContent(/^20%$/)
    expect(within(meshes()[0]).getByText('1 of 5 GB · Qwen for Classrooms')).toBeInTheDocument()
    early.unmount()

    // `progress` keeps its last value after a failure.
    const failed = renderView(<MyLooms />, {
      looms: { mine: [my(classrooms, 'member', { runtime: runtime(classrooms.id, 'error', { error: 'Disk full' }) })], progress: { [SMALL.id]: part } },
    })
    expect(meshes()).toEqual([])
    expect(document.querySelector('.mine__side')).toBeNull()
    failed.unmount()

    // The engine pack isn't a model; a finished file and a loom not synced here aren't downloads.
    const none = renderView(<MyLooms />, {
      looms: {
        mine: [
          my(classrooms, 'member', { runtime: runtime(classrooms.id, 'serving') }),
          my(lanPublic, 'member'),
        ],
        progress: { 'engine:cuda': { bytes: 1, total: 2 }, [SMALL.id]: part, [LARGE.id]: { bytes: 1, total: 2 } },
        diskUsage: [{ modelId: SMALL.id, bytes: 5e9, complete: true }],
      },
    })
    expect(meshes()).toEqual([])
    none.unmount()
  })

  it('"Waiting for you" shows "12 min ago · offers 16 GB"', async () => {
    const { user } = renderView(<MyLooms />, {
      looms: {
        mine: [my(lanPublic, 'owner'), my(internetPublic, 'owner'), my(fullLoom, 'owner')],
        requestsByLoom: {
          [lanPublic.id]: [
            asked(lanPublic, { createdAt: minutesAgo(12), offer: { memoryGB: 16, computePct: 80 } }),
            asked(lanPublic, { uid: 'u-emil', displayName: 'Emil Roth', createdAt: minutesAgo(120), offer: { memoryGB: 8, computePct: 60 } }),
          ],
          [internetPublic.id]: [asked(internetPublic, { createdAt: minutesAgo(3), offer: { memoryGB: 7.3, computePct: 80 } })],
        },
      },
    })
    const card = waitingCard('Kreuzberg Flatshare')
    expect(within(card).getByText('Clara Neumann')).toHaveClass('who__n')
    expect(within(card).getByText('12 min ago · offers 16 GB')).toHaveClass('who__s')
    expect(within(card).getByText('Emil Roth')).toBeInTheDocument()
    expect(within(card).getByText('2 h ago · offers 8 GB')).toBeInTheDocument()
    expect(within(waitingCard('Translators’ Guild')).getByText('3 min ago · offers 7.3 GB')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 2, name: 'Waiting for you Indie Game Writers' })).toBeNull()

    await user.click(within(card).getByRole('link', { name: 'Review requests' }))
    expect(location.hash).toBe('#loom/LM-F3BA-6PKW/requests')
  })

  it('older request says "No offer (older app)"', () => {
    renderView(<MyLooms />, {
      looms: { mine: [my(lanPublic, 'owner')], requestsByLoom: { [lanPublic.id]: [asked(lanPublic, { createdAt: minutesAgo(12) })] } },
    })
    expect(within(waitingCard('Kreuzberg Flatshare')).getByText('12 min ago · No offer (older app)')).toBeInTheDocument()
  })

  it('Requested row "Waiting for approval", "David Otieno approves requests", Served "–", Withdraw', () => {
    const nairobi: Loom = { ...internetPublic, id: 'LM-N4RB-7SCH', name: 'Open Science Nairobi', cap: 10, memberCount: 5, ownerUid: 'u-david', ownerName: 'David Otieno' }
    renderView(<MyLooms />, {
      looms: { pending: [{ loom: nairobi, request: asked(nairobi, { uid: UID, displayName: 'Mira Lindqvist' }) }] },
    })
    const r = row('Open Science Nairobi')
    expect(r).toHaveClass('lrow', `t${threadOf(SMALL.id)}`)
    expect(within(r).getByText('Requested')).toHaveClass('tag')
    expect(within(r).getByText('Internet')).toHaveClass('tag')
    expect(within(r).getByText(SMALL.name)).toHaveClass('mchip')
    expect(within(r).getByRole('img', { name: '5 of 10 seats taken' })).toBeInTheDocument()
    expect(within(cell(r, 'This machine')).getByText('Waiting for approval')).toHaveClass('pill', 'pill--waiting')
    expect(within(cell(r, 'This machine')).getByText('David Otieno approves requests')).toHaveClass('hint')
    expect(within(cell(r, 'Served')).getByText('–')).toHaveClass('lrow__served')
    expect(within(r).getByRole('button', { name: 'Withdraw request to Open Science Nairobi' })).toHaveClass('btn', 'btn--line', 'btn--s')
    expect(within(r).queryByRole('link', { name: /^(Open|Use)/ })).toBeNull()
  })

  it('waiting rows withdraw', async () => {
    let done!: () => void
    vi.mocked(withdrawJoinRequest).mockImplementationOnce(() => new Promise<void>((resolve) => { done = resolve }))
    const request: JoinRequest = { ...requests[0], uid: UID, loomId: privateLoom.id, ownerUid: privateLoom.ownerUid, displayName: 'Mira Lindqvist' }
    const { user } = renderView(<MyLooms />, {
      looms: { mine: [my(internetPublic, 'member')], pending: [{ loom: privateLoom, request }] },
    })
    const waiting = row('Saturday Robotics Club')
    expect(rowNames()).toEqual(['Translators’ Guild', 'Saturday Robotics Club'])
    expect(subscribeUsageForDay).not.toHaveBeenCalledWith(privateLoom.id, expect.anything(), expect.anything())
    expect(tileValue('Looms')).toHaveTextContent(/^1$/)
    expect(tile('Looms')).toHaveTextContent('0 owned')

    const withdraw = within(waiting).getByRole('button', { name: 'Withdraw request to Saturday Robotics Club' })
    await user.dblClick(withdraw)
    expect(withdraw).toBeDisabled()
    expect(withdrawJoinRequest).toHaveBeenCalledTimes(1)
    expect(withdrawJoinRequest).toHaveBeenCalledWith(privateLoom.id, UID)
    expect(announce).not.toHaveBeenCalled()
    await act(async () => done())
    expect(announce).toHaveBeenCalledWith('Request withdrawn')
    expect(withdraw).toBeEnabled()
    expect(screen.getByRole('heading', { level: 1, name: 'My looms' })).toHaveFocus()

    // A failed write is announced too, and the button comes back.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(withdrawJoinRequest).mockRejectedValueOnce({ code: 'unavailable' })
    await user.click(withdraw)
    expect(announce).toHaveBeenLastCalledWith('Couldn’t withdraw the request. Try again.')
    expect(withdraw).toBeEnabled()
    warn.mockRestore()
  })

  it('empty state', async () => {
    const { unmount } = renderView(<MyLooms />, { looms: { ready: false } })
    expect(screen.getByRole('heading', { level: 1, name: 'My looms' })).toBeInTheDocument()
    expect(screen.queryByText('No looms yet.')).toBeNull()   // nothing until the looms have loaded
    expect(document.querySelector('.eyebrow')).toBeNull()
    unmount()

    const { user } = renderView(<MyLooms />)
    expect(screen.getByText('No looms yet.')).toHaveClass('empty')
    expect(document.querySelector('.tile')).toBeNull()
    expect(screen.queryByRole('article')).toBeNull()
    await user.click(screen.getByRole('link', { name: 'Find a loom' }))
    expect(location.hash).toBe('#discover')
    await user.click(screen.getByRole('link', { name: 'Create loom' }))
    expect(location.hash).toBe('#create')
  })

  it('keeps the h1 mounted when the looms load, so the route’s focus stays on it', () => {
    // The inner provider wins: `renderView`'s own contexts never change.
    const state = (ready: boolean): LoomsState => ({
      ready, configsReady: true, mine: [], pending: [], requestsByLoom: {}, pendingTotal: 0, runtimeStatus: null, progress: {}, diskUsage: [],
      roleIn: () => null, refreshDisk: () => {}, deleteModel: async () => {},
    })
    const { rerender } = renderView(<LoomsContext value={state(false)}><MyLooms /></LoomsContext>)
    const h1 = screen.getByRole('heading', { level: 1, name: 'My looms' })
    h1.focus()
    rerender(<LoomsContext value={state(true)}><MyLooms /></LoomsContext>)
    expect(screen.getByText('No looms yet.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'My looms' })).toBe(h1)
    expect(h1).toHaveFocus()
  })
})
