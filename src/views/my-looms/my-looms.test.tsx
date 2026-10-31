import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { withdrawJoinRequest } from '../../data/requests'
import type { JoinRequest, Loom, ModelConfig, RuntimeStatus, UsageDoc } from '../../data/types'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import { sampleIdentity } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { fullLoom, internetPublic, lanPublic, models, privateLoom, requests } from '../common/fixtures'
import type { MyLoom } from '../common/LoomsContext'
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
const runtime = (loomId: string, state: RuntimeStatus['looms'][number]['state']): RuntimeStatus['looms'][number] => ({
  loomId, state, load: 0, layers: null, isHead: false, error: null,
  usage: { day: usageDay(new Date()), requestsServed: 0, tokensServed: 0, requestsMade: 0 },
})
const my = (loom: Loom, role: MyLoom['role'], o: Partial<MyLoom> = {}): MyLoom => ({
  loom, role, model: loom.modelId === LARGE.id ? LARGE : SMALL, config: null, runtime: null, ...o,
})
const usage = (uid: string, requestsServed: number): UsageDoc => ({
  uid, day: usageDay(new Date()), requestsServed, tokensServed: requestsServed * 100, requestsMade: 0, updatedAt: Timestamp.fromMillis(0),
})

/** `subscribeUsageForDay` calls back at once with the loom's docs in `byLoom` (none when it has no entry). */
function usageIs(byLoom: Record<string, UsageDoc[]>) {
  vi.mocked(subscribeUsageForDay).mockImplementation((loomId, _day, cb) => {
    cb(byLoom[loomId] ?? [])
    return () => {}
  })
}

const row = (name: string) => screen.getByRole('heading', { level: 3, name }).closest('article') as HTMLElement
const cell = (r: HTMLElement, label: string) => within(r).getByText(label, { selector: '.kv > span' }).parentElement as HTMLElement
const stat = (label: string) => screen.getByText(label, { selector: 'dt' }).parentElement as HTMLElement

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
    expect(screen.getByRole('heading', { level: 1, name: 'My looms' })).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Kreuzberg Flatshare', 'Translators’ Guild', 'Saturday Robotics Club',
    ])

    const owned = row('Kreuzberg Flatshare')
    expect(within(owned).getByText('Owner')).toHaveClass('tag', 'tag--owner')
    expect(within(owned).getByText('Local')).toHaveClass('net-chip')
    expect(within(owned).getByText(LARGE.name, { selector: '.model' })).toBeInTheDocument()
    expect(within(owned).queryByText('Member')).toBeNull()
    expect(cell(owned, 'Members')).toHaveTextContent('Members 3 / 6')
    expect(within(row('Translators’ Guild')).getByText('Member')).not.toHaveClass('tag--owner')
    expect(within(row('Translators’ Guild')).getByText('Internet')).toHaveClass('net-chip')
    expect(within(row('Translators’ Guild')).queryByText('Closed')).toBeNull()
    expect(within(row('Saturday Robotics Club')).getByText('Closed')).toHaveClass('net-chip')

    // Served today: this user's requestsServed in today's (UTC) usage docs, per loom and summed.
    expect(cell(row('Translators’ Guild'), 'Served today')).toHaveTextContent('1,200')
    expect(cell(owned, 'Served today')).toHaveTextContent('30')
    expect(cell(row('Saturday Robotics Club'), 'Served today')).toHaveTextContent('0')
    expect(subscribeUsageForDay).toHaveBeenCalledWith(internetPublic.id, usageDay(new Date()), expect.any(Function))
    expect(stat('Looms')).toHaveTextContent('3 1 owned')
    expect(stat('Served today')).toHaveTextContent('1,230')
    expect(within(stat('Served today')).getByRole('button', { name: 'About served today' })).toHaveAccessibleDescription(
      'Requests this machine handled today, across your looms.',
    )

    await user.click(within(owned).getByRole('button', { name: 'Open Kreuzberg Flatshare' }))
    expect(location.hash).toBe('#loom/LM-F3BA-6PKW')
    await user.click(within(row('Translators’ Guild')).getByRole('button', { name: `Use ${SMALL.name}` }))
    expect(location.hash).toBe('#loom/LM-T4GN-8RVA/use')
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
    expect(within(row('Translators’ Guild')).getByRole('button', { name: '2 requests' })).toBeInTheDocument()
    expect(within(row('Indie Game Writers')).queryByRole('button', { name: /request/ })).toBeNull()
    expect(within(row('Saturday Robotics Club')).queryByRole('button', { name: /request/ })).toBeNull()

    await user.click(within(row('Kreuzberg Flatshare')).getByRole('button', { name: '1 request' }))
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
    expect(within(status('Kreuzberg Flatshare')).getByText('Idle')).toHaveClass('status', 'status--waiting')
    expect(within(status('Translators’ Guild')).getByText('Paused')).toHaveClass('status--paused')
    expect(within(status('Translators’ Guild')).queryByText('Serving')).toBeNull()
    expect(within(status('Saturday Robotics Club')).getByText('Serving')).toHaveClass('status--serving')
    expect(within(status('Saturday Robotics Club')).getByText('Full copy · 75% of requests')).toBeInTheDocument()
    expect(within(status('Indie Game Writers')).getByText('Downloading 50%')).toHaveClass('status--downloading')
    expect(within(status('Indie Game Writers')).getByText('2.7 of 5.4 GB')).toBeInTheDocument()
  })

  it('memory given sums non-paused looms', () => {
    renderView(<MyLooms />, {
      looms: {
        mine: [
          my(internetPublic, 'owner', { config: config(9) }),
          my(lanPublic, 'member', { config: config(13.5) }),
          my(privateLoom, 'member', { config: config(9, true) }),
          my({ ...fullLoom, status: 'closed' }, 'member', { config: config(9) }),
          my({ ...internetPublic, id: 'LM-N0CF-6G7X', name: 'No Config Yet' }, 'member'),
        ],
      },
    })
    expect(stat('Memory given')).toHaveTextContent('22.5 of 27 GB')
    expect(stat('Looms')).toHaveTextContent('5 1 owned')
  })

  it('waiting rows withdraw', async () => {
    let done!: () => void
    vi.mocked(withdrawJoinRequest).mockImplementationOnce(() => new Promise<void>((resolve) => { done = resolve }))
    const request: JoinRequest = { ...requests[0], uid: UID, loomId: privateLoom.id, ownerUid: privateLoom.ownerUid, displayName: 'Mira Lindqvist' }
    const { user } = renderView(<MyLooms />, {
      looms: { mine: [my(internetPublic, 'member')], pending: [{ loom: privateLoom, request }] },
    })
    const waiting = row('Saturday Robotics Club')
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Translators’ Guild', 'Saturday Robotics Club'])
    expect(within(waiting).getByText('Requested')).toHaveClass('tag')
    expect(within(waiting).getByText('Internet')).toHaveClass('net-chip')
    expect(within(cell(waiting, 'This machine')).getByText('Waiting for approval')).toHaveClass('status--waiting')
    expect(cell(waiting, 'This machine')).toHaveTextContent('Tobias Klein approves requests')
    expect(cell(waiting, 'Served today')).toHaveTextContent('–')
    expect(cell(waiting, 'Members')).toHaveTextContent('Members 4 / 8')
    expect(within(waiting).queryByRole('button', { name: /^(Open|Use)/ })).toBeNull()
    expect(subscribeUsageForDay).not.toHaveBeenCalledWith(privateLoom.id, expect.anything(), expect.anything())
    expect(stat('Looms')).toHaveTextContent('1 0 owned')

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
    unmount()

    const { user } = renderView(<MyLooms />)
    expect(screen.getByText('No looms yet.')).toHaveClass('empty')
    expect(screen.queryByText('Looms', { selector: 'dt' })).toBeNull()
    expect(screen.queryByRole('article')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Find a loom' }))
    expect(location.hash).toBe('#discover')
    await user.click(screen.getByRole('button', { name: 'Create loom' }))
    expect(location.hash).toBe('#create')
  })
})
