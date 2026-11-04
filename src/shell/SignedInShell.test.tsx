import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { User } from 'firebase/auth'
import { reconcileAcl } from '../data/acl'
import { subscribeMyLooms } from '../data/looms'
import { subscribeOwnerPendingRequests } from '../data/requests'
import { ensureUserDoc } from '../data/users'
import { clearMocks, mockCommands } from '../ipc/mocks'
import { internetPublic, members, requests } from '../views/common/fixtures'
import { SignedInShell } from './SignedInShell'

// Every data export the providers, the background hooks and the views call: a factory without one throws
// `No "x" export is defined on the mock`, and a module left unmocked reaches `dataContext()`.
const { sub, write } = vi.hoisted(() => ({
  /** A subscription that calls back at once with `value` (its callback is argument `cbAt`); unsubscribing is a no-op. */
  sub: (cbAt: number, value: unknown) => vi.fn((...a: unknown[]) => {
    ;(a[cbAt] as (v: unknown) => void)(value)
    return () => {}
  }),
  write: () => vi.fn(async (..._a: unknown[]) => {}),
}))

vi.mock('firebase/auth')
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.0' }))
vi.mock('../lib/firebase', () => ({ auth: {} }))
vi.mock('../data/users', () => ({ ensureUserDoc: vi.fn() }))
vi.mock('../data/acl', () => ({ reconcileAcl: vi.fn(), subscribeAcl: vi.fn(() => () => {}), aclDrifted: vi.fn(() => false), repairAcl: vi.fn() }))
vi.mock('../data/looms', () => ({
  subscribeMyLooms: sub(1, []), subscribePublicLooms: sub(0, []), subscribeLoom: sub(1, null),
  getLoom: vi.fn(async () => null), createLoom: write(), updateLoom: write(), transferOwnership: write(), closeLoom: write(),
  stampGiven: write(),
}))
vi.mock('../data/requests', () => ({
  subscribeMyPendingRequests: sub(1, []), subscribeOwnerPendingRequests: sub(1, []), subscribePendingRequests: sub(1, []),
  subscribeMyRequest: sub(2, null),
  sendJoinRequest: write(), withdrawJoinRequest: write(), approveJoinRequest: write(), declineJoinRequest: write(),
  canRequestAgainAt: () => null,
}))
vi.mock('../data/configs', () => ({ subscribeConfigs: sub(2, {}), saveConfig: write() }))
vi.mock('../data/machines', () => ({ getMachine: vi.fn(async () => null), saveMachine: write() }))
vi.mock('../data/members', () => ({
  subscribeMembers: sub(1, []), removeMember: write(), leaveLoom: write(), updateMyMember: write(),
}))
vi.mock('../data/presence', () => ({
  subscribePresence: sub(1, {}), subscribeHead: sub(1, null),
  createPresenceWriter: vi.fn(() => ({ write: vi.fn(), stop: vi.fn(async () => {}) })), claimHead: write(), releaseHead: write(),
}))
vi.mock('../data/usage', () => ({ usageDay: () => '2026-10-31', subscribeUsageForDay: sub(2, []), writeUsage: write() }))

const BANNER = 'Check your inbox for a link to verify your email.'

function userOf(over: Partial<User> = {}): User {
  return {
    uid: 'u1', displayName: 'Mira Lindqvist', email: 'mira@example.com', emailVerified: true,
    providerData: [{ providerId: 'google.com' }], ...over,
  } as User
}

beforeEach(() => {
  vi.mocked(ensureUserDoc).mockResolvedValue(undefined)
  vi.mocked(reconcileAcl).mockResolvedValue({ checked: [], fixed: [], failed: [] })
  mockCommands()
})
afterEach(() => {
  cleanup()   // before clearMocks: unmounting stops the LAN beacon through the mock core
  clearMocks()
  vi.clearAllMocks()
  history.replaceState(null, '', '#')
})

describe('SignedInShell', () => {
  it('renders the view for the hash and sets the title', async () => {
    history.replaceState(null, '', '#my-looms')
    render(<SignedInShell user={userOf()} />)
    expect(screen.getByRole('heading', { level: 1, name: 'My looms' })).toBeInTheDocument()
    expect(document.title).toBe('My looms · Shareloom')
    expect(screen.getByRole('main')).toHaveAttribute('id', 'main')
    expect(screen.getByRole('link', { name: /^My looms/ })).toHaveAttribute('aria-current', 'page')
    await waitFor(() => expect(reconcileAcl).toHaveBeenCalledWith('u1'))
  })

  it('focuses the new view’s heading after navigation', async () => {
    history.replaceState(null, '', '#discover')
    render(<SignedInShell user={userOf()} />)
    const main = screen.getByRole('main')
    expect(screen.getByRole('heading', { level: 1, name: 'Discover' })).not.toHaveFocus()
    main.scrollTop = 240

    await userEvent.click(screen.getByRole('link', { name: /^My looms/ }))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'My looms' })).toHaveFocus())
    expect(main.scrollTop).toBe(0)
    expect(document.title).toBe('My looms · Shareloom')
  })

  it('shows the verify-email banner for unverified password users', async () => {
    const { rerender } = render(<SignedInShell user={userOf({ emailVerified: false, providerData: [{ providerId: 'password' }] as User['providerData'] })} />)
    expect(screen.getByText(BANNER)).toBeInTheDocument()
    // A solid row under the bar, not a line in the view.
    expect(screen.getByText(BANNER).closest('.topbar')).not.toBeNull()
    expect(screen.getByText(BANNER)).toHaveClass('topbar__note')
    expect(screen.getByRole('main')).not.toContainElement(screen.getByText(BANNER))

    rerender(<SignedInShell user={userOf({ emailVerified: true, providerData: [{ providerId: 'password' }] as User['providerData'] })} />)
    expect(screen.queryByText(BANNER)).toBeNull()

    rerender(<SignedInShell user={userOf({ emailVerified: false })} />)
    expect(screen.queryByText(BANNER)).toBeNull()
    await waitFor(() => expect(reconcileAcl).toHaveBeenCalled())
  })

  it('the shell is the one .app root, with the bar and the view straight inside it', async () => {
    history.replaceState(null, '', '#discover')
    render(<SignedInShell user={userOf()} />)
    const shell = document.querySelector('.shell')
    expect(shell).toHaveClass('app')
    expect(shell).not.toHaveClass('shell--over')
    expect(document.querySelectorAll('.app')).toHaveLength(1)
    expect(document.querySelector('.topbar')!.parentElement).toBe(shell)
    expect(document.querySelector('.view')!.parentElement).toBe(screen.getByRole('main'))
    await waitFor(() => expect(reconcileAcl).toHaveBeenCalled())
  })

  it('shows my looms count, the requests waiting and this machine in the top bar', async () => {
    vi.mocked(subscribeMyLooms).mockImplementationOnce((_uid, cb) => {
      cb([{ loom: internetPublic, role: 'owner', member: members[1] }])
      return () => {}
    })
    vi.mocked(subscribeOwnerPendingRequests).mockImplementationOnce((_uid, cb) => {
      cb(requests)
      return () => {}
    })
    render(<SignedInShell user={userOf()} />)
    // The count joins the link's name, hence the prefix match.
    const link = screen.getByRole('link', { name: /^My looms/ })
    expect(link.querySelector('.nav__n')).toHaveTextContent('1')
    expect(within(link).getByLabelText('1 join requests waiting')).toHaveTextContent('1')
    expect(await screen.findByRole('link', { name: 'Mira’s MacBook Pro · Online' })).toHaveAttribute('href', '#machine')
  })
})
