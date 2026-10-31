import { render, screen } from '@testing-library/react'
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

it('chip appears only when ready and restarts on click', async () => {
  const user = userEvent.setup()
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  expect(screen.getByText('Version 0.3.1 is ready')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Restart to update' }))
  expect(restartToUpdate).toHaveBeenCalled()
})

it('chip warns that looms pause when one is serving', () => {
  h.mine = [{ runtime: { state: 'serving' } }]
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  expect(screen.getByText('Your looms pause while Shareloom restarts.')).toBeVisible()
})

it('chip warns that looms pause when one is loading', () => {
  h.mine = [{ runtime: { state: 'loading' } }]
  setState({ kind: 'ready', version: '0.3.1' })
  render(<UpdateChip />)
  expect(screen.getByText('Your looms pause while Shareloom restarts.')).toBeVisible()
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
