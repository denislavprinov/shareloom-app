import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import type { UpdaterState } from './updater'
import { restartToUpdate } from './updater'
import { UpdateChip } from './UpdateChip'

const h = vi.hoisted(() => ({ state: { kind: 'idle' } as UpdaterState, mine: [] as { runtime: { state: string } | null }[] }))
vi.mock('./updater', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./updater')>()),
  getUpdaterState: () => h.state,
  subscribeUpdater: () => () => {},
  restartToUpdate: vi.fn(async () => {}),
}))
vi.mock('../views/common/LoomsContext', () => ({ useLooms: () => ({ mine: h.mine }) }))
const setState = (s: UpdaterState) => {
  h.state = s
}
beforeEach(() => {
  h.state = { kind: 'idle' }
  h.mine = []
  vi.clearAllMocks()
})

const chip = () => screen.getByRole('button', { name: 'Version 0.3.1 is ready' })
const panel = () => document.getElementById(chip().getAttribute('aria-controls')!)

it('chip appears only when ready and restarts on click', async () => {
  const user = userEvent.setup()
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  expect(chip()).toHaveClass('upchip')
  expect(chip()).toBeVisible()
  expect(restartToUpdate).not.toHaveBeenCalled()
  await user.click(chip())
  expect(restartToUpdate).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Restart to update' }))
  expect(restartToUpdate).toHaveBeenCalled()
})

it('upchip opens the panel with "Your looms pause while Shareloom restarts."', async () => {
  const user = userEvent.setup()
  h.mine = [{ runtime: { state: 'serving' } }]
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  const note = screen.getByText('Your looms pause while Shareloom restarts.')
  expect(chip()).toHaveAttribute('aria-expanded', 'false')
  expect(note).not.toBeVisible()
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull()

  await user.click(chip())
  expect(chip()).toHaveAttribute('aria-expanded', 'true')
  expect(panel()).toHaveClass('upfull')
  expect(panel()).toContainElement(note)
  expect(note).toBeVisible()
  expect(within(panel()!).getByText('Version 0.3.1 is ready')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Restart to update' })).toHaveClass('btn', 'btn--volt')
})

it('chip warns that looms pause when one is loading', async () => {
  const user = userEvent.setup()
  h.mine = [{ runtime: { state: 'loading' } }]
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  await user.click(chip())
  expect(screen.getByText('Your looms pause while Shareloom restarts.')).toBeVisible()
})

it('upchip closes on Escape with focus back on the chip', async () => {
  const user = userEvent.setup()
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  await user.click(chip())
  await user.click(screen.getByRole('button', { name: 'Restart to update' }))
  await user.keyboard('{Escape}')
  expect(chip()).toHaveAttribute('aria-expanded', 'false')
  expect(panel()).not.toBeVisible()
  expect(chip()).toHaveFocus()
})

it('upchip closes on a click outside, and stays open on one inside', async () => {
  const user = userEvent.setup()
  setState({ kind: 'ready', version: '0.3.1' })
  render(
    <>
      <p>Elsewhere</p>
      <UpdateChip />
    </>,
  )
  await user.click(chip())
  await user.click(within(panel()!).getByText('Version 0.3.1 is ready'))
  expect(chip()).toHaveAttribute('aria-expanded', 'true')

  await user.click(screen.getByText('Elsewhere'))
  expect(chip()).toHaveAttribute('aria-expanded', 'false')
  expect(chip()).toHaveFocus()
})

it('chip has no pause warning when no loom is serving or loading', () => {
  h.mine = [{ runtime: { state: 'idle' } }, { runtime: null }]
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  expect(screen.queryByText('Your looms pause while Shareloom restarts.')).toBeNull()
})

it('chip renders nothing when idle', () => {
  setState({ kind: 'idle' })
  expect(render(<UpdateChip />).container).toBeEmptyDOMElement()
})
