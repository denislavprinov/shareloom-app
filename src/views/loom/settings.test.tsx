import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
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
// As on the artboard: eight members of a ten-seat split of Qwen3 32B.
const berlin: Loom = { ...lanPublic, cap: 10, memberCount: 8 }
const jonas: Member = { ...members[1], uid: 'u-jonas', displayName: 'Jonas Berg', machineId: 'm-jonas', city: 'Hamburg' }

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

it('cap ruler can’t go below members', async () => {
  const { user } = setup({ loom: berlin })
  const cap = screen.getByRole('slider', { name: 'Participant cap' })
  expect(cap).toHaveAttribute('min', '8')
  expect(cap).toHaveAttribute('aria-valuetext', '10 people')
  expect(screen.getByRole('button', { name: 'About the cap' })).toHaveAccessibleDescription('Can’t go below the 8 current members.')

  fireEvent.change(cap, { target: { value: '8' } })
  fireEvent.keyDown(cap, { key: 'ArrowLeft' })
  expect(cap).toHaveValue('8')

  await user.click(save())
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(berlin.id, { visibility: 'public', cap: 8 })

  cleanup()
  setup()
  expect(screen.getByRole('slider', { name: 'Participant cap' })).toHaveAttribute('min', '2')
  expect(screen.queryByRole('button', { name: 'About the cap' })).not.toBeInTheDocument()
})

it('a member joining after a slide raises what Save sends to the new minimum', async () => {
  const model = models.find((m) => m.id === berlin.modelId) as CatalogueModel
  const view = (loom: Loom) => <Settings loom={loom} model={model} members={members} />
  const { user, rerender } = renderView(view(berlin))
  const cap = screen.getByRole('slider', { name: 'Participant cap' })
  fireEvent.change(cap, { target: { value: '8' } })
  expect(cap).toHaveValue('8')

  rerender(view({ ...berlin, memberCount: 9 }))
  expect(cap).toHaveAttribute('min', '9')

  await user.click(save())
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(berlin.id, { visibility: 'public', cap: 9 })
})

it('no minimums fields, none saved', async () => {
  // A copies loom whose minimums sit under the old memory floor, a split, a lan loom and a loom with none at all.
  const looms: Loom[] = [
    { ...internetPublic, minimums: { cpuCores: 8, gpu: 'none', vramGB: null, ramGB: 4, os: ['macos', 'windows', 'linux'], downMbps: 100, upMbps: 20, latencyMs: 100 } },
    { ...internetPublic, layout: 'split' },
    lanPublic,
    { ...internetPublic, minimums: undefined },
  ]
  for (const loom of looms) {
    const { user, container } = setup({ loom })
    expect(container).not.toHaveTextContent(/minimum/i)
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'GPU' })).not.toBeInTheDocument()

    await user.click(save())
    expect(updateLoom).toHaveBeenLastCalledWith(loom.id, { visibility: 'public', cap: loom.cap })
    expect(statusLine()).toHaveTextContent('Saved. Current members stay.')
    cleanup()
  }
  expect(updateLoom).toHaveBeenCalledTimes(looms.length)
})

it('the form follows the artboard', () => {
  setup({ loom: berlin })
  expect(screen.getByText('Anyone can ask to join, with whatever their machine can give. You see their offer in Requests. If every seat is taken and the loom is still short, raise the cap.')).toHaveClass('hint')
  expect(save()).toHaveClass('btn--ink')
  expect(save().closest('form')).toHaveClass('card', 'form', 't5')
  expect(screen.getByRole('heading', { name: 'Who can join' })).toHaveClass('h')
  expect(screen.getByRole('heading', { name: 'Ownership' })).toHaveClass('h')
  expect(screen.getByRole('heading', { name: 'Close this loom' })).toHaveClass('h')
})

it('saves visibility and cap', async () => {
  const write = deferred()
  vi.mocked(updateLoom).mockReturnValue(write.promise)
  const { user } = setup()
  const visibility = screen.getByRole('group', { name: 'Visibility' })
  expect(within(visibility).getByRole('button', { name: 'Public' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByText('Listed in Discover.')).toHaveClass('hint')
  expect(statusLine()).toBeEmptyDOMElement()
  expect(statusLine()).toHaveAttribute('role', 'status')

  await user.click(within(visibility).getByRole('button', { name: 'Private' }))
  expect(screen.getByText('Joined by ID only.')).toBeInTheDocument()
  fireEvent.change(screen.getByRole('slider', { name: 'Participant cap' }), { target: { value: '20' } })

  await user.dblClick(save())
  expect(updateLoom).toHaveBeenCalledExactlyOnceWith(ID, { visibility: 'private', cap: 20 })
  expect(save()).toBeDisabled()

  await act(async () => write.resolve())
  expect(save()).toBeEnabled()
  expect(statusLine()).toHaveTextContent('Saved. Current members stay.')
  expect(statusLine()).not.toHaveClass('hint--warn')
  expect(announce).toHaveBeenLastCalledWith('Saved. Current members stay.')

  vi.mocked(updateLoom).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await user.click(save())
  expect(statusLine()).toHaveTextContent('Couldn’t save. Try again.')
  expect(statusLine()).toHaveClass('hint--warn')
  expect(announce).toHaveBeenLastCalledWith('Couldn’t save. Try again.')
  expect(save()).toBeEnabled()

  // A change makes the last message stale, and the warning's dot goes with it.
  await user.click(within(visibility).getByRole('button', { name: 'Public' }))
  expect(statusLine()).toBeEmptyDOMElement()
  expect(statusLine()).not.toHaveClass('hint--warn')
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

it('Transfer confirm says the owner stays a member', async () => {
  const { user } = setup({ members: [members[0], { ...jonas, displayName: 'Jonas Weber' }] })
  const open = screen.getByRole('button', { name: 'Transfer', expanded: false })
  expect(open).toHaveClass('btn--line')
  await user.click(open)
  const confirm = confirmOf('Make Jonas Weber the owner? You stay a member.')
  expect(confirm).toBeVisible()
  expect(confirm).toHaveClass('confirm--plain')
  expect(within(confirm).getByRole('button', { name: 'Keep' })).toHaveClass('btn--line', 'btn--s')
  expect(within(confirm).getByRole('button', { name: 'Transfer' })).toHaveClass('btn--ink', 'btn--s')
})

it('Close confirm says what stops, and for how many', async () => {
  const { user } = setup({ loom: berlin })
  await user.click(screen.getByRole('button', { name: 'Close loom' }))
  const confirm = confirmOf('Stops Qwen3 32B for all 8 members.')
  expect(confirm).toBeVisible()
  expect(confirm).toHaveClass('confirm--plain')
  expect(within(confirm).getByRole('button', { name: 'Keep' })).toHaveClass('btn--line', 'btn--s')
  expect(within(confirm).getByRole('button', { name: 'Close for everyone' })).toHaveClass('btn--ink', 'btn--s')
})

it('close needs a confirm', async () => {
  const write = deferred()
  vi.mocked(closeLoom).mockReturnValue(write.promise)
  const { user } = setup()
  const open = screen.getByRole('button', { name: 'Close loom' })
  expect(open).toHaveClass('btn--danger')
  expect(open).not.toHaveClass('btn--glass')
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
