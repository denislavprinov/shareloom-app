import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { signOut, type User } from 'firebase/auth'
import { clearMocks, mockCommands } from '../ipc/mocks'
import { auth } from '../lib/firebase'
import type { UpdaterState } from '../update/updater'
import { CHECK_FAILED, checkForUpdates } from '../update/updater'
import { AccountMenu } from './AccountMenu'

const upd = vi.hoisted(() => ({ state: { kind: 'idle' } as UpdaterState }))
vi.mock('firebase/auth')
vi.mock('../lib/firebase', () => ({ auth: {} }))
vi.mock('./session', () => ({
  useSession: () => ({
    user: { uid: 'u1', displayName: 'Mira Lindqvist', email: 'mira@example.com' } as User,
    displayName: 'Mira Lindqvist',
    identity: null,
  }),
}))
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.3.0' }))
vi.mock('../update/updater', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../update/updater')>()),
  getUpdaterState: () => upd.state,
  subscribeUpdater: () => () => {},
  checkForUpdates: vi.fn(async () => {}),
}))

let calls: { cmd: string; args: unknown }[]
const syncs = () => calls.filter((c) => c.cmd === 'runtime_sync').map((c) => c.args)

beforeEach(() => {
  upd.state = { kind: 'idle' }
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

  it('shows the version and checks for updates on click', async () => {
    const user = userEvent.setup()
    render(<AccountMenu />)
    await user.click(screen.getByRole('button', { name: /mira@example\.com/ }))
    expect(await screen.findByText('Version 0.3.0')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Check for updates' }))
    expect(checkForUpdates).toHaveBeenCalledWith({ manual: true })
  })

  it.each([
    [{ kind: 'up-to-date' }, 'You’re up to date'],
    [{ kind: 'error', message: CHECK_FAILED }, CHECK_FAILED],
    [{ kind: 'downloading', version: '0.3.1', percent: 42 }, 'Downloading 0.3.1… 42%'],
  ] as [UpdaterState, string][])('menu status %#', async (state, text) => {
    upd.state = state
    const user = userEvent.setup()
    const { container } = render(<AccountMenu />)
    await user.click(screen.getByRole('button', { name: /mira@example\.com/ }))
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(text)
  })
})
