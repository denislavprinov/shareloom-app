import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { evaluateChecks } from '../../checks/evaluate'
import { subscribeLoom } from '../../data/looms'
import { subscribeMembers } from '../../data/members'
import { subscribePresence } from '../../data/presence'
import { approveJoinRequest, declineJoinRequest } from '../../data/requests'
import type { JoinRequest, Loom } from '../../data/types'
import { subscribeUsageForDay } from '../../data/usage'
import { clearMocks, mockCommands, sampleIdentity } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { cpu16, fullLoom, internetPublic, lanPublic, members, models, requests } from '../common/fixtures'
import { LoomsContext, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { renderView } from '../common/test-utils'
import { LoomView } from './LoomView'
import { Requests } from './Requests'

vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/requests', () => ({ approveJoinRequest: vi.fn(), declineJoinRequest: vi.fn() }))
vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../../data/looms', () => ({ subscribeLoom: vi.fn() }))
vi.mock('../../data/members', () => ({ subscribeMembers: vi.fn(), removeMember: vi.fn(), leaveLoom: vi.fn() }))
vi.mock('../../data/presence', () => ({ subscribePresence: vi.fn() }))
vi.mock('../../data/usage', async (importOriginal) => ({
  usageDay: (await importOriginal<typeof import('../../data/usage')>()).usageDay, subscribeUsageForDay: vi.fn(),
}))

const ID = internetPublic.id
const minutesAgo = (n: number) => Timestamp.fromMillis(Date.now() - n * 60_000)
const clara: JoinRequest = { ...requests[0], createdAt: minutesAgo(12) }

/** A lan request from a CPU-only machine with no speed test: same network, no Net chip, no Speed fact. */
const emil: JoinRequest = {
  ...requests[0], uid: 'u-emil', loomId: lanPublic.id, ownerUid: lanPublic.ownerUid, displayName: 'Emil Roth',
  machine: { ...cpu16, speed: null },
  checks: evaluateChecks({
    network: 'lan', layout: 'split', minimums: lanPublic.minimums, model: models[1], machine: { ...cpu16, speed: null }, modelOnDiskGB: 0,
    sameNetwork: true,
  }).checks,
  createdAt: minutesAgo(125),
}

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

const setup = (loom: Loom, list: JoinRequest[]) => renderView(<Requests loom={loom} requests={list} />)
const rowOf = (name: string) => screen.getByText(name, { selector: '.req__who b' }).closest('.req') as HTMLElement
const fact = (row: HTMLElement, label: string) => within(row).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent
const chips = (row: HTMLElement) => within(within(row).getByRole('list', { name: 'Checks passed' })).getAllByRole('listitem').map((li) => li.textContent)

beforeEach(() => {
  mockCommands()
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.clearAllMocks()
})

it('lists pending requests with machine facts and passed chips', () => {
  const { rerender } = setup(internetPublic, [clara])
  expect(screen.getByRole('heading', { level: 2, name: 'Requests' })).toHaveAttribute('tabindex', '-1')
  expect(screen.getByRole('button', { name: 'About requests' }))
    .toHaveAccessibleDescription('Machines that passed every check. They join when you approve.')
  expect(screen.getByText('1 waiting · 2 of 12 members')).toBeInTheDocument()

  const row = rowOf('Clara Neumann')
  expect(within(row).getByText('12 min ago')).toHaveClass('hint')
  expect(fact(row, 'Device')).toBe('Apple M2 Ultra, 128 GB')
  expect(fact(row, 'Memory')).toBe('128 GB')
  expect(fact(row, 'GPU')).toBe('76-core GPU 96 GB')
  expect(fact(row, 'OS')).toBe('15.3')
  expect(fact(row, 'Speed')).toBe('940 ↓ / 110 ↑ Mbps')
  // Download, upload and latency make one Net chip.
  expect(chips(row)).toEqual(['CPU', 'GPU', 'RAM', 'OS', 'Net', 'Holds whole model', 'Disk'])
  expect(within(row).getByRole('button', { name: 'Decline Clara Neumann' })).toHaveClass('btn--glass')
  expect(within(row).getByRole('button', { name: 'Approve Clara Neumann' })).toHaveClass('btn--dark')
  expect(within(row).getByRole('button', { name: 'Approve Clara Neumann' })).toBeEnabled()

  rerender(<Requests loom={lanPublic} requests={[emil]} />)
  const lan = rowOf('Emil Roth')
  expect(within(lan).getByText('2 h ago')).toBeInTheDocument()
  expect(fact(lan, 'Device')).toBe('Intel Core i7-8700')
  expect(fact(lan, 'Memory')).toBe('16 GB')
  expect(fact(lan, 'GPU')).toBe('None')
  expect(fact(lan, 'OS')).toBe('Ubuntu 24.04')
  expect(within(lan).queryByText('Speed')).not.toBeInTheDocument()
  expect(chips(lan)).toEqual(['CPU', 'GPU', 'RAM', 'OS', 'Same network', 'Disk'])
  expect(screen.getByText('1 waiting · 3 of 6 members')).toBeInTheDocument()

  rerender(<Requests loom={internetPublic} requests={[]} />)
  expect(screen.getByText('No requests.')).toHaveClass('empty')
  expect(screen.getByText('0 waiting · 2 of 12 members')).toBeInTheDocument()
})

it('approve calls approveJoinRequest once on a double click and announces', async () => {
  const write = deferred()
  vi.mocked(approveJoinRequest).mockReturnValue(write.promise)
  const { user } = setup(internetPublic, [clara, { ...emil, loomId: ID }])

  const approve = screen.getByRole('button', { name: 'Approve Clara Neumann' })
  await user.dblClick(approve)
  expect(approveJoinRequest).toHaveBeenCalledExactlyOnceWith(ID, clara)
  // Every Approve and Decline waits while one is in flight.
  for (const b of screen.getAllByRole('button', { name: /^(Approve|Decline) / })) expect(b).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Decline Emil Roth' }))
  expect(declineJoinRequest).not.toHaveBeenCalled()

  await act(async () => write.resolve())
  expect(announce).toHaveBeenCalledExactlyOnceWith('Approved Clara Neumann')
  expect(screen.getByRole('heading', { level: 2, name: 'Requests' })).toHaveFocus()
  expect(approve).toBeEnabled()

  // A refused approval (full, closed or decided meanwhile): one message, the buttons come back.
  vi.mocked(approveJoinRequest).mockRejectedValueOnce(new Error('loom-full'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(approve)
  expect(announce).toHaveBeenLastCalledWith('Couldn’t update the request.')
  expect(approve).toBeEnabled()
})

it('approve is disabled with the full-loom hint when memberCount == cap', () => {
  setup(fullLoom, [{ ...clara, loomId: fullLoom.id }])
  const approve = screen.getByRole('button', { name: 'Approve Clara Neumann' })
  expect(approve).toBeDisabled()
  expect(approve).toHaveAccessibleDescription('Loom is full. Raise the cap or remove a member.')
  expect(screen.getByText('Loom is full. Raise the cap or remove a member.')).toHaveClass('hint')
  expect(screen.getByRole('button', { name: 'Decline Clara Neumann' })).toBeEnabled()
  expect(screen.getByText('1 waiting · 4 of 4 members')).toBeInTheDocument()

  cleanup()
  setup(internetPublic, [clara])
  expect(screen.queryByText('Loom is full. Raise the cap or remove a member.')).not.toBeInTheDocument()
})

it('owners of open looms get Requests with its count and Settings, until the role changes', async () => {
  vi.mocked(useSession).mockReturnValue({ user: { uid: 'u-sofia' } as User, displayName: 'Sofia Marchetti', identity: sampleIdentity })
  const subscribed = <T,>(value: T) => (...args: unknown[]) => {
    ;(args.find((a) => typeof a === 'function') as (v: T) => void)(value)
    return () => {}
  }
  vi.mocked(subscribeLoom).mockImplementation(subscribed(internetPublic))
  vi.mocked(subscribeMembers).mockImplementation(subscribed(members))
  vi.mocked(subscribePresence).mockImplementation(subscribed({}))
  vi.mocked(subscribeUsageForDay).mockImplementation(subscribed([]))
  const state = (role: MyLoom['role']): LoomsState => ({
    ready: true, configsReady: true, pending: [], requestsByLoom: { [ID]: [clara] }, pendingTotal: 1,
    runtimeStatus: null, progress: {}, diskUsage: [], roleIn: () => role,
    refreshDisk: () => {}, deleteModel: async () => {},
    mine: [{ loom: internetPublic, role, model: models[0], config: null, runtime: null }],
  })
  const ui = (role: MyLoom['role']) => <LoomsContext value={state(role)}><LoomView /></LoomsContext>
  const { user, rerender } = renderView(ui('owner'), { hash: `#loom/${ID}/requests` })

  const tabs = screen.getByRole('group', { name: 'Loom sections' })
  expect(within(tabs).getAllByRole('button').map((b) => b.textContent)).toEqual(['Overview', 'Use', 'Requests 1', 'Settings'])
  expect(within(tabs).getByRole('button', { name: 'Requests 1' })).toHaveAttribute('aria-pressed', 'true')
  expect(within(tabs).getByText('1')).toHaveClass('badge')
  expect(rowOf('Clara Neumann')).toBeInTheDocument()

  await user.click(within(tabs).getByRole('button', { name: 'Settings' }))
  expect(location.hash).toBe(`#loom/${ID}/settings`)
  expect(screen.getByRole('heading', { level: 2, name: 'Who can join' })).toBeInTheDocument()

  // Ownership handed over: the owner tabs go and the view falls back to Overview.
  rerender(ui('member'))
  expect(within(tabs).getAllByRole('button').map((b) => b.textContent)).toEqual(['Overview', 'Use'])
  expect(within(tabs).getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('heading', { level: 2, name: 'Request share' })).toBeInTheDocument()
})

it('decline calls declineJoinRequest', async () => {
  vi.mocked(declineJoinRequest).mockResolvedValue()
  const { user } = setup(internetPublic, [clara])
  await user.click(screen.getByRole('button', { name: 'Decline Clara Neumann' }))
  expect(declineJoinRequest).toHaveBeenCalledExactlyOnceWith(ID, 'u-clara')
  expect(approveJoinRequest).not.toHaveBeenCalled()
  expect(announce).toHaveBeenCalledExactlyOnceWith('Declined Clara Neumann')
  expect(screen.getByRole('heading', { level: 2, name: 'Requests' })).toHaveFocus()

  vi.mocked(declineJoinRequest).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(screen.getByRole('button', { name: 'Decline Clara Neumann' }))
  expect(announce).toHaveBeenLastCalledWith('Couldn’t update the request.')
})
