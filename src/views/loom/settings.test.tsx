import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { closeLoom, transferOwnership, updateLoom } from '../../data/looms'
import type { Loom, Member } from '../../data/types'
import { clearMocks, mockCommands } from '../../ipc/mocks'
import { announce } from '../common/announce'
import { internetPublic, lanPublic, members, models } from '../common/fixtures'
import { renderView } from '../common/test-utils'
import { Settings } from './Settings'

vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/looms', () => ({ updateLoom: vi.fn(), transferOwnership: vi.fn(), closeLoom: vi.fn() }))

const ID = internetPublic.id
const DEFAULT_LINE = 'Current members stay, even below new minimums.'
const lena: Member = { ...members[0], uid: 'u-lena', displayName: 'Lena Vogel', machineId: 'm-lena', city: null }
const jonas: Member = { ...members[1], uid: 'u-jonas', displayName: 'Jonas Berg', machineId: 'm-jonas', city: 'Hamburg' }
const lanMembers: Member[] = [lena, { ...members[1] }, jonas]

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

function setup(o: { loom?: Loom; model?: CatalogueModel; members?: Member[] } = {}) {
  const loom = o.loom ?? internetPublic
  return renderView(<Settings loom={loom} model={o.model ?? models.find((m) => m.id === loom.modelId) as CatalogueModel} members={o.members ?? members} />)
}

const num = (name: string) => screen.getByRole('spinbutton', { name })
const save = () => screen.getByRole('button', { name: 'Save changes' })
const statusLine = () => save().nextElementSibling as HTMLElement
const confirmOf = (text: string) => screen.getByText(text).closest('.confirm') as HTMLElement

beforeEach(() => {
  mockCommands()
  vi.mocked(updateLoom).mockResolvedValue()
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.clearAllMocks()
})

it('cap cannot go below memberCount', async () => {
  const { user } = setup({ loom: lanPublic, members: lanMembers })
  expect(screen.getByRole('slider', { name: 'Participant cap' })).toHaveAttribute('min', '3')
  expect(screen.getByRole('button', { name: 'About the cap' })).toHaveAccessibleDescription('Can’t go below the 3 current members.')

  const cap = num('Participant cap, number')
  await user.clear(cap)
  await user.type(cap, '1')
  await user.tab()
  expect(cap).toHaveValue(3)

  // Enter submits without a blur: the typed value is clamped before it is sent.
  await user.clear(cap)
  await user.type(cap, '1{Enter}')
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(lanPublic.id, expect.objectContaining({ cap: 3 }))

  cleanup()
  setup()
  expect(screen.getByRole('slider', { name: 'Participant cap' })).toHaveAttribute('min', '2')
  expect(screen.queryByRole('button', { name: 'About the cap' })).not.toBeInTheDocument()
})

it('internet save is blocked below the memory floor with the exact message', async () => {
  const model: CatalogueModel = { ...models[0], memoryGB: 27 }
  const loom: Loom = { ...internetPublic, minimums: { ...internetPublic.minimums, gpu: 'none', vramGB: null, ramGB: 40 } }
  const { user } = setup({ loom, model })
  expect(statusLine()).toHaveTextContent(DEFAULT_LINE)

  await user.click(save())
  expect(updateLoom).not.toHaveBeenCalled()
  expect(statusLine()).toHaveTextContent('Set the minimum memory to 45 GB or more.')
  expect(statusLine()).toHaveAttribute('role', 'status')
  expect(announce).toHaveBeenLastCalledWith('Set the minimum memory to 45 GB or more.')

  // A VRAM minimum counts in full.
  await user.click(within(screen.getByRole('group', { name: 'GPU' })).getByRole('button', { name: 'Min. VRAM' }))
  await user.click(save())
  expect(updateLoom).not.toHaveBeenCalled()
  expect(statusLine()).toHaveTextContent('Set the minimum memory to 27 GB or more.')

  await user.click(within(screen.getByRole('group', { name: 'GPU' })).getByRole('button', { name: 'None required' }))
  for (const os of ['macOS', 'Windows', 'Linux']) await user.click(screen.getByRole('checkbox', { name: os }))
  await user.clear(num('RAM'))
  await user.type(num('RAM'), '45')
  await user.click(save())
  expect(updateLoom).not.toHaveBeenCalled()
  expect(statusLine()).toHaveTextContent('Pick at least one operating system.')

  await user.click(screen.getByRole('checkbox', { name: 'Linux' }))
  await user.click(save())
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(ID, expect.objectContaining({
    minimums: expect.objectContaining({ gpu: 'none', vramGB: null, ramGB: 45, os: ['linux'] }),
  }))
})

it('split internet settings keep the speed fields and skip the floor', async () => {
  // 4 GB of RAM is far below the 45 GB a copies loom of this 27 GB model would need.
  const { user } = setup({
    loom: { ...internetPublic, layout: 'split', minimums: { ...internetPublic.minimums, gpu: 'none', vramGB: null } },
    model: { ...models[0], memoryGB: 27 },
  })
  expect(num('Download')).toBeInTheDocument()
  await user.clear(num('RAM'))
  await user.type(num('RAM'), '4')
  await user.click(save())
  expect(statusLine()).toHaveTextContent('Saved. Current members stay.')
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(ID, expect.objectContaining({
    minimums: expect.objectContaining({ gpu: 'none', vramGB: null, ramGB: 4 }),
  }))
})

it('lan settings have no speed fields and no floor', async () => {
  // 16 GB of RAM is far below the 64 GB a 38 GB model would need on an internet loom.
  const { user } = setup({ loom: lanPublic, members: lanMembers })
  for (const label of ['Download', 'Upload', 'Latency']) expect(screen.queryByRole('spinbutton', { name: label })).not.toBeInTheDocument()
  expect(num('RAM')).toHaveValue(16)

  await user.click(save())
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(lanPublic.id, {
    visibility: 'public', cap: 6,
    minimums: { ...lanPublic.minimums, ramGB: 16, downMbps: null, upMbps: null, latencyMs: null },
  })
  expect(statusLine()).toHaveTextContent('Saved. Current members stay.')
})

it('saves visibility, cap and minimums', async () => {
  const write = deferred()
  vi.mocked(updateLoom).mockReturnValue(write.promise)
  const { user } = setup()
  const visibility = screen.getByRole('group', { name: 'Visibility' })
  expect(within(visibility).getByRole('button', { name: 'Public' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByText('Listed in Discover.')).toHaveClass('hint')
  expect(screen.getByRole('button', { name: 'About minimums' })).toHaveAccessibleDescription('Checked before anyone joins.')
  expect(num('Download')).toHaveValue(100)

  await user.click(within(visibility).getByRole('button', { name: 'Private' }))
  expect(screen.getByText('Joined by ID only.')).toBeInTheDocument()
  await user.clear(num('Participant cap, number'))
  await user.type(num('Participant cap, number'), '20')
  await user.clear(num('RAM'))
  await user.type(num('RAM'), '48')
  // Leaving Min. VRAM sends no VRAM minimum.
  await user.click(within(screen.getByRole('group', { name: 'GPU' })).getByRole('button', { name: 'Any GPU' }))

  await user.dblClick(save())
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(ID, {
    visibility: 'private', cap: 20,
    minimums: { ...internetPublic.minimums, gpu: 'any', vramGB: null, ramGB: 48 },
  })
  expect(save()).toBeDisabled()

  await act(async () => write.resolve())
  expect(save()).toBeEnabled()
  expect(statusLine()).toHaveTextContent('Saved. Current members stay.')
  expect(announce).toHaveBeenLastCalledWith('Saved. Current members stay.')

  vi.mocked(updateLoom).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(save())
  expect(statusLine()).toHaveTextContent('Couldn’t save. Try again.')
  expect(announce).toHaveBeenLastCalledWith('Couldn’t save. Try again.')
  expect(save()).toBeEnabled()
})

it('transfer needs a confirm and calls transferOwnership once', async () => {
  const write = deferred()
  vi.mocked(transferOwnership).mockReturnValue(write.promise)
  const { user } = setup({ members: [...members, jonas] })
  const select = screen.getByRole('combobox', { name: 'Transfer to' })
  expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Mira Lindqvist', 'Jonas Berg'])

  const open = screen.getByRole('button', { name: 'Transfer', expanded: false })
  await user.click(open)
  expect(open).toHaveAttribute('aria-expanded', 'true')
  const confirm = confirmOf('Make Mira Lindqvist the owner? You stay a member.')
  await user.click(within(confirm).getByRole('button', { name: 'Keep' }))
  expect(confirm).not.toBeVisible()
  expect(open).toHaveFocus()
  expect(transferOwnership).not.toHaveBeenCalled()

  await user.selectOptions(select, 'Jonas Berg')
  await user.click(open)
  expect(confirm).toHaveTextContent('Make Jonas Berg the owner? You stay a member.')
  await user.dblClick(within(confirm).getByRole('button', { name: 'Transfer' }))
  expect(transferOwnership).toHaveBeenCalledExactlyOnceWith(ID, 'u-jonas')
  expect(within(confirm).getByRole('button', { name: 'Transfer' })).toBeDisabled()

  await act(async () => write.resolve())
  expect(announce).toHaveBeenCalledExactlyOnceWith('Jonas Berg owns the loom now')

  vi.mocked(transferOwnership).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(open)
  await user.click(within(confirm).getByRole('button', { name: 'Transfer' }))
  expect(announce).toHaveBeenLastCalledWith('Couldn’t transfer the loom. Try again.')

  // Nobody to hand it to.
  cleanup()
  setup({ members: [members[0]] })
  expect(screen.getByRole('combobox', { name: 'Transfer to' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Transfer' })).toBeDisabled()
  expect(screen.getByText('No other members yet.')).toHaveClass('hint')
})

it('transfer copy says it is immediate', async () => {
  const { user, container } = setup()
  expect(container).not.toHaveTextContent(/accept/i)
  await user.click(screen.getByRole('button', { name: 'Transfer' }))
  expect(screen.getByText('Make Mira Lindqvist the owner? You stay a member.')).toBeVisible()
  expect(container).not.toHaveTextContent(/accept/i)
})

it('close needs a confirm', async () => {
  const write = deferred()
  vi.mocked(closeLoom).mockReturnValue(write.promise)
  const { user } = setup()
  const open = screen.getByRole('button', { name: 'Close loom' })
  expect(open).toHaveClass('btn--glass', 'btn--danger')
  expect(open).toHaveAttribute('aria-expanded', 'false')

  await user.click(open)
  expect(open).toHaveAttribute('aria-expanded', 'true')
  const confirm = confirmOf(`Stops ${models[0].name} for all 2 members.`)
  await user.click(within(confirm).getByRole('button', { name: 'Keep' }))
  expect(confirm).not.toBeVisible()
  expect(open).toHaveFocus()
  expect(closeLoom).not.toHaveBeenCalled()

  await user.click(open)
  await user.dblClick(within(confirm).getByRole('button', { name: 'Close for everyone' }))
  expect(closeLoom).toHaveBeenCalledExactlyOnceWith(ID)
  await act(async () => write.resolve())
  expect(announce).toHaveBeenCalledExactlyOnceWith('Loom closed')

  vi.mocked(closeLoom).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(open)
  await user.click(within(confirm).getByRole('button', { name: 'Close for everyone' }))
  expect(announce).toHaveBeenLastCalledWith('Couldn’t close the loom. Try again.')
})
