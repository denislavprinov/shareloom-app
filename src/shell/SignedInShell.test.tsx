import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { User } from 'firebase/auth'
import { reconcileAcl } from '../data/acl'
import { ensureUserDoc } from '../data/users'
import { clearMocks, mockCommands } from '../ipc/mocks'
import { SignedInShell } from './SignedInShell'

vi.mock('firebase/auth')
vi.mock('../lib/firebase', () => ({ auth: {} }))
vi.mock('../data/users', () => ({ ensureUserDoc: vi.fn() }))
vi.mock('../data/acl', () => ({ reconcileAcl: vi.fn() }))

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
    expect(screen.getByRole('link', { name: 'My looms' })).toHaveAttribute('aria-current', 'page')
    await waitFor(() => expect(reconcileAcl).toHaveBeenCalledWith('u1'))
  })

  it('focuses the new view’s heading after navigation', async () => {
    history.replaceState(null, '', '#discover')
    render(<SignedInShell user={userOf()} />)
    const main = screen.getByRole('main')
    expect(screen.getByRole('heading', { level: 1, name: 'Discover' })).not.toHaveFocus()
    main.scrollTop = 240

    await userEvent.click(screen.getByRole('link', { name: 'My looms' }))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'My looms' })).toHaveFocus())
    expect(main.scrollTop).toBe(0)
    expect(document.title).toBe('My looms · Shareloom')
  })

  it('shows the verify-email banner for unverified password users', async () => {
    const { rerender } = render(<SignedInShell user={userOf({ emailVerified: false, providerData: [{ providerId: 'password' }] as User['providerData'] })} />)
    expect(screen.getByText(BANNER)).toBeInTheDocument()

    rerender(<SignedInShell user={userOf({ emailVerified: true, providerData: [{ providerId: 'password' }] as User['providerData'] })} />)
    expect(screen.queryByText(BANNER)).toBeNull()

    rerender(<SignedInShell user={userOf({ emailVerified: false })} />)
    expect(screen.queryByText(BANNER)).toBeNull()
    await waitFor(() => expect(reconcileAcl).toHaveBeenCalled())
  })
})
