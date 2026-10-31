import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { signOut, type User } from 'firebase/auth'
import { clearMocks, mockCommands } from '../ipc/mocks'
import { auth } from '../lib/firebase'
import { AccountMenu } from './AccountMenu'

vi.mock('firebase/auth')
vi.mock('../lib/firebase', () => ({ auth: {} }))
vi.mock('./session', () => ({
  useSession: () => ({
    user: { uid: 'u1', displayName: 'Mira Lindqvist', email: 'mira@example.com' } as User,
    displayName: 'Mira Lindqvist',
    identity: null,
  }),
}))

let calls: { cmd: string; args: unknown }[]
const syncs = () => calls.filter((c) => c.cmd === 'runtime_sync').map((c) => c.args)

beforeEach(() => {
  vi.mocked(signOut).mockResolvedValue(undefined)
  calls = mockCommands().calls
})
afterEach(() => {
  clearMocks()
  vi.clearAllMocks()
})

const chip = () => screen.getByRole('button', { name: /Mira Lindqvist/ })

describe('AccountMenu', () => {
  it('shows initials, name and email on the chip', () => {
    render(<AccountMenu />)
    expect(chip()).toHaveClass('account', 'glass', 'glass--chip')
    expect(within(chip()).getByText('ML')).toHaveClass('avatar')
    expect(within(chip()).getByText('Mira Lindqvist')).toBeInTheDocument()
    expect(within(chip()).getByText('mira@example.com')).toBeInTheDocument()
    expect(chip()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })

  it('opens, signs out, and closes on Escape with focus back on the chip', async () => {
    const user = userEvent.setup()
    render(<AccountMenu />)
    await user.click(chip())
    expect(chip()).toHaveAttribute('aria-expanded', 'true')
    const panel = document.getElementById(chip().getAttribute('aria-controls')!)
    expect(panel).toHaveClass('account-menu', 'glass')
    expect(panel).toBeVisible()

    await user.click(within(panel!).getByRole('button', { name: 'Sign out' }))
    expect(signOut).toHaveBeenCalledWith(auth)

    await user.keyboard('{Escape}')
    expect(chip()).toHaveAttribute('aria-expanded', 'false')
    expect(panel).not.toBeVisible()
    expect(chip()).toHaveFocus()
  })

  it('stops the runtime once signed out', async () => {
    const user = userEvent.setup()
    render(<AccountMenu />)
    await user.click(chip())
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await vi.waitFor(() => expect(syncs()).toEqual([{ looms: [] }]))
  })

  it('keeps the runtime when signing out fails', async () => {
    vi.mocked(signOut).mockRejectedValue(new Error('offline'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const user = userEvent.setup()
    render(<AccountMenu />)
    await user.click(chip())
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Signing out failed', expect.any(Error)))
    expect(syncs()).toEqual([])
    warn.mockRestore()
  })

  it('closes on a click outside', async () => {
    const user = userEvent.setup()
    render(
      <>
        <p>Elsewhere</p>
        <AccountMenu />
      </>,
    )
    await user.click(chip())
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await user.click(screen.getByText('Elsewhere'))
    expect(chip()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
    expect(chip()).toHaveFocus()
  })
})
