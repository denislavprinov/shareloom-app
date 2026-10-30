import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { reconcileAcl } from '../data/acl'
import { ensureUserDoc } from '../data/users'
import { clearMocks, mockCommands, sampleIdentity } from '../ipc/mocks'
import { SessionProvider, useSession } from './session'

vi.mock('../data/users', () => ({ ensureUserDoc: vi.fn() }))
vi.mock('../data/acl', () => ({ reconcileAcl: vi.fn() }))

const mira = { uid: 'u1', displayName: 'Mira Lindqvist', email: 'mira@example.com' } as User

function Probe() {
  const { user, displayName, identity } = useSession()
  return <p>{`${user.uid} ${displayName} ${identity?.machineId ?? 'no identity'}`}</p>
}

function renderSession(user: User) {
  return render(
    <StrictMode>
      <SessionProvider user={user}>
        <Probe />
      </SessionProvider>
    </StrictMode>,
  )
}

beforeEach(() => {
  vi.mocked(ensureUserDoc).mockResolvedValue(undefined)
  vi.mocked(reconcileAcl).mockResolvedValue({ checked: [], fixed: [], failed: [] })
})
afterEach(() => {
  clearMocks()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('SessionProvider', () => {
  it('ensures the user doc, loads the identity and reconciles /acl once per uid', async () => {
    const { calls } = mockCommands()
    const { rerender } = renderSession(mira)
    expect(await screen.findByText(`u1 Mira Lindqvist ${sampleIdentity.machineId}`)).toBeInTheDocument()
    expect(ensureUserDoc).toHaveBeenCalledExactlyOnceWith('u1', 'Mira Lindqvist')
    expect(reconcileAcl).toHaveBeenCalledExactlyOnceWith('u1')
    expect(calls.filter((c) => c.cmd === 'machine_identity')).toHaveLength(1)

    // A new User object for the same uid (a token refresh) starts nothing again.
    rerender(
      <StrictMode>
        <SessionProvider user={{ ...mira } as User}>
          <Probe />
        </SessionProvider>
      </StrictMode>,
    )
    expect(ensureUserDoc).toHaveBeenCalledTimes(1)

    rerender(
      <StrictMode>
        <SessionProvider user={{ uid: 'u2', displayName: null, email: 'kenji@example.com' } as User}>
          <Probe />
        </SessionProvider>
      </StrictMode>,
    )
    await waitFor(() => expect(reconcileAcl).toHaveBeenLastCalledWith('u2'))
    expect(ensureUserDoc).toHaveBeenLastCalledWith('u2', 'kenji')
    expect(ensureUserDoc).toHaveBeenCalledTimes(2)
    expect(reconcileAcl).toHaveBeenCalledTimes(2)
  })

  it('warns, without showing anything, when they fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(ensureUserDoc).mockRejectedValue(new Error('offline'))
    vi.mocked(reconcileAcl).mockResolvedValue({ checked: ['LM-7K3Q-92XD'], fixed: [], failed: [{ loomId: 'LM-7K3Q-92XD', reason: 'permission-denied' }] })
    mockCommands({ machine_identity: () => Promise.reject({ code: 'io', message: 'disk full' }) })
    renderSession(mira)
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(3))
    expect(screen.getByText('u1 Mira Lindqvist no identity')).toBeInTheDocument()
  })
})
