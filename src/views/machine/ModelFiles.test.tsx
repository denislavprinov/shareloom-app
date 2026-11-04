import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { Timestamp } from 'firebase/firestore'
import type { Loom, ModelConfig } from '../../data/types'
import type { ModelFile } from '../../ipc/commands'
import { sampleProbe } from '../../ipc/mocks'
import { announce } from '../common/announce'
import { internetPublic, lanPublic, models, privateLoom } from '../common/fixtures'
import { LoomsContext, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { renderView } from '../common/test-utils'
import { ModelFiles } from './ModelFiles'

vi.mock('../common/announce', () => ({ announce: vi.fn() }))

const SMALL = models[0]
const LARGE = models[1]
const config = (o: Partial<ModelConfig> = {}): ModelConfig => ({
  memoryGB: 9.6, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: Timestamp.fromMillis(0), ...o,
})
const my = (loom: Loom, o: Partial<MyLoom> = {}): MyLoom => ({
  loom, role: 'member', model: loom.modelId === LARGE.id ? LARGE : SMALL, config: config(), member: null, runtime: null, ...o,
})
const GB = 1e9
const file = (modelId: string, gb: number, complete = true): ModelFile => ({ modelId, bytes: gb * GB, complete })
type Run = NonNullable<MyLoom['runtime']>
const run = (loomId: string, state: Run['state'] = 'serving'): Run => ({
  loomId, state, load: 0.2, layers: null, isHead: false, error: null,
  usage: { day: '2026-10-31', requestsServed: 0, tokensServed: 0, requestsMade: 0 },
})
const row = (name: string) => screen.getByRole('rowheader', { name: new RegExp(`^${name}`) }).closest('tr') as HTMLTableRowElement

/** LoomsContext as LoomsProvider would give it, for a test whose context changes. */
const state = (o: Partial<LoomsState>): LoomsState => ({
  ready: true, configsReady: true, mine: [], pending: [], requestsByLoom: {}, pendingTotal: 0,
  runtimeStatus: null, progress: {}, diskUsage: [], roleIn: () => null, refreshDisk: () => {}, deleteModel: async () => {},
  ...o,
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('lists each model with its looms and size, and totals them', () => {
  renderView(<ModelFiles freeDiskGB={412} />, { looms: {
    mine: [my(internetPublic, { runtime: run(internetPublic.id) }), my(privateLoom)],
    diskUsage: [file(SMALL.id, 5), file('old-model-7b', 4.4)],
  } })
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' }).closest('.sec-head')).toHaveClass('sec-head--on')
  expect(screen.getByText('They stay on this machine until you delete them.')).toHaveClass('hint')
  const table = screen.getByRole('table')
  expect(table).toHaveClass('tbl', 'tbl--glass')
  expect(table.closest('.tblw')).toHaveClass('gl', 'gl--deep')
  expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Model', 'Used by', 'On disk', 'Actions'])
  expect(row('Qwen3 8B').cells[1]).toHaveTextContent('Translators’ Guild, Saturday Robotics Club (not on this machine)')
  expect(within(row('Qwen3 8B')).getByRole('link', { name: 'Translators’ Guild' })).toHaveAttribute('href', `#loom/${internetPublic.id}`)
  expect(row('Qwen3 8B').cells[2]).toHaveTextContent('5 GB')
  expect(row('old-model-7b')).toHaveTextContent('Not in this version of Shareloom')
  expect(row('old-model-7b').cells[1]).toHaveTextContent('No loom')
  expect([...(table.querySelector('tfoot tr') as HTMLTableRowElement).cells].map((c) => c.textContent)).toEqual(['Total', '412 GB free', '9.4 GB', ''])
})

it('says so when there is nothing, and keeps the footer', () => {
  renderView(<ModelFiles freeDiskGB={412} />)
  expect(screen.getByText('No models downloaded yet.')).toHaveClass('empty')
  expect(screen.getByRole('table').querySelector('tfoot tr')).toHaveTextContent('412 GB free')
})

it('a model in use can’t be deleted, and says why', () => {
  renderView(<ModelFiles freeDiskGB={412} />, { looms: {
    mine: [my(internetPublic, { runtime: run(internetPublic.id, 'paused') })], diskUsage: [file(SMALL.id, 5)],
  } })
  const button = screen.getByRole('button', { name: 'Delete Qwen3 8B' })
  expect(button).toBeDisabled()
  expect(button).toHaveAccessibleDescription('In use by Translators’ Guild')
  expect(screen.getByText('In use by Translators’ Guild')).toBeInTheDocument()
})

it('a loom on another machine or a closed one doesn’t block Delete', () => {
  renderView(<ModelFiles freeDiskGB={412} />, { looms: {
    mine: [my({ ...internetPublic, status: 'closed' }), my(privateLoom)], diskUsage: [file(SMALL.id, 5)],
  } })
  expect(screen.getByRole('button', { name: 'Delete Qwen3 8B' })).toBeEnabled()
  expect(row('Qwen3 8B').cells[1]).toHaveTextContent('Translators’ Guild (closed), Saturday Robotics Club (not on this machine)')
})

it('Delete asks first, and Keep goes back', async () => {
  const deleteModel = vi.fn(async () => {})
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { looms: { diskUsage: [file(SMALL.id, 5)], deleteModel } })
  const button = screen.getByRole('button', { name: 'Delete Qwen3 8B' })
  await user.click(button)
  expect(button).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Delete Qwen3 8B? A loom that needs it downloads 5 GB again.').closest('.confirm')).toHaveClass('confirm--plain')
  expect(deleteModel).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Keep' }))
  expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull()
  expect(button).toHaveFocus()
})

// `deleteModel` stays pending through the double click: resolved at once, the confirm is gone before the second click,
// whose mousedown on the detached button moves the focus to `body`, and the test passes with the guard removed.
it('Delete model deletes once on a double click, announces, re-probes and moves the focus', async () => {
  let done = () => {}
  const deleteModel = vi.fn(() => new Promise<void>((resolve) => { done = resolve }))
  const reprobe = vi.fn(async () => sampleProbe)
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { machine: { reprobe }, looms: { diskUsage: [file(SMALL.id, 5), file('old-model-7b', 4.4)], deleteModel } })
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  const confirm = screen.getByRole('button', { name: 'Delete model' })
  await user.dblClick(confirm)
  expect(deleteModel).toHaveBeenCalledOnce()
  expect(deleteModel).toHaveBeenCalledWith(SMALL.id)
  expect(confirm).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Delete old-model-7b' })).toBeDisabled()
  await act(async () => done())
  expect(announce).toHaveBeenCalledWith('Deleted Qwen3 8B')
  expect(reprobe).toHaveBeenCalled()
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toHaveFocus()
})

it('a refused delete says to try again and the second try works', async () => {
  const deleteModel = vi.fn()
    .mockRejectedValueOnce({ code: 'model/in-use', message: 'In use by a loom' })
    .mockResolvedValueOnce(undefined)
  const reprobe = vi.fn(async () => sampleProbe)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { machine: { reprobe }, looms: { diskUsage: [file(SMALL.id, 5)], deleteModel } })
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  await user.click(screen.getByRole('button', { name: 'Delete model' }))
  const message = screen.getByText('Still in use by a loom. Try again in a moment.')
  expect(message).toHaveClass('hint', 'hint--warn')
  expect(announce).toHaveBeenCalledWith('Still in use by a loom. Try again in a moment.')
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toHaveFocus()
  expect(reprobe).toHaveBeenCalledOnce()
  expect(warn).not.toHaveBeenCalled()
  const button = screen.getByRole('button', { name: 'Delete Qwen3 8B' })
  expect(button).toBeEnabled()
  await user.click(button)
  await user.click(screen.getByRole('button', { name: 'Delete model' }))
  expect(screen.queryByText('Still in use by a loom. Try again in a moment.')).toBeNull()
  expect(deleteModel).toHaveBeenCalledTimes(2)
  expect(announce).toHaveBeenCalledWith('Deleted Qwen3 8B')
})

it('any other failure names the model', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const deleteModel = vi.fn().mockRejectedValueOnce({ code: 'error', message: 'disk' })
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { looms: { diskUsage: [file(SMALL.id, 5)], deleteModel } })
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  await user.click(screen.getByRole('button', { name: 'Delete model' }))
  expect(screen.getByText('Couldn’t delete Qwen3 8B. Try again.')).toHaveClass('hint', 'hint--warn')
  expect(warn).toHaveBeenCalled()
})

it('an open confirm closes when the model comes into use', async () => {
  const diskUsage = [file(SMALL.id, 5)]
  const ui = (mine: MyLoom[]) => <LoomsContext value={state({ mine, diskUsage })}><ModelFiles freeDiskGB={412} /></LoomsContext>
  const { user, rerender } = renderView(ui([]))
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  expect(screen.getByRole('button', { name: 'Keep' })).toBeInTheDocument()
  rerender(ui([my(internetPublic, { runtime: run(internetPublic.id) })]))
  expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Delete Qwen3 8B' })).toBeDisabled()
  rerender(ui([]))
  expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull()
})

it('a partial and a file outside the catalogue have their own question', async () => {
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { looms: { diskUsage: [file(LARGE.id, 3.1, false), file('old-model-7b', 4.4)] } })
  expect(row('Qwen3 32B')).toHaveTextContent('Partial download')
  expect(row('Qwen3 32B').cells[2]).toHaveTextContent('3.1 of 34.8 GB')
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 32B' }))
  expect(screen.getByText('Delete this partial download of Qwen3 32B? A loom that needs it starts over.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Delete download' })).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Keep' }))
  await user.click(screen.getByRole('button', { name: 'Delete old-model-7b' }))
  expect(screen.getByText('Delete old-model-7b? This version of Shareloom can’t download it again.')).toBeInTheDocument()
})

it('reads the model files on mount and when a loom syncs or leaves', () => {
  const refreshDisk = vi.fn()
  const ui = (o: Partial<LoomsState>) => <LoomsContext value={state({ refreshDisk, ...o })}><ModelFiles freeDiskGB={412} /></LoomsContext>
  const { rerender } = renderView(ui({ mine: [my(internetPublic, { runtime: run(internetPublic.id) }), my(privateLoom)] }))
  expect(refreshDisk).toHaveBeenCalledTimes(1)
  const both = [my(internetPublic, { runtime: run(internetPublic.id) }), my(privateLoom, { runtime: run(privateLoom.id) })]
  rerender(ui({ mine: both }))
  expect(refreshDisk).toHaveBeenCalledTimes(2)
  rerender(ui({ mine: both.map((m) => ({ ...m })), progress: { [SMALL.id]: { bytes: 1, total: 2 } } }))
  expect(refreshDisk).toHaveBeenCalledTimes(2)
})

it('shows GPU engine progress while the CUDA pack downloads', () => {
  const GIB = 2 ** 30
  const mine = [my(internetPublic)]
  const diskUsage = [{ modelId: SMALL.id, bytes: 5e9, complete: true }]
  const cuda = (gb: number) => ({ 'engine:cuda': { bytes: Math.round(gb * GIB), total: Math.round(1.5 * GIB) } })
  renderView(<ModelFiles freeDiskGB={900} />, { looms: { mine, diskUsage, progress: cuda(0.6) } })
  expect(screen.getAllByRole('rowheader').map((th) => th.textContent)).toEqual(['Qwen3 8B', 'GPU engine'])
  expect([...row('GPU engine').cells].map((c) => c.textContent)).toEqual(['GPU engine', '0.6 of 1.5 GB', ''])
  // The engine isn't a model file: the total leaves it out.
  const total = screen.getByRole('table').querySelector('tfoot tr') as HTMLTableRowElement
  expect(total.cells[2]).toHaveTextContent(/^5 GB$/)
  cleanup()

  // Downloaded: the row goes.
  renderView(<ModelFiles freeDiskGB={900} />, { looms: { mine, diskUsage, progress: cuda(1.5) } })
  expect(screen.getAllByRole('rowheader').map((th) => th.textContent)).toEqual(['Qwen3 8B'])
  expect(screen.queryByText('GPU engine')).not.toBeInTheDocument()
})

it('a downloading model and a paused download say so under the name', () => {
  renderView(<ModelFiles freeDiskGB={412} />, { looms: {
    mine: [my(lanPublic, { runtime: run(lanPublic.id, 'downloading') }), my(internetPublic, { runtime: run(internetPublic.id, 'paused') })],
    diskUsage: [file(SMALL.id, 1, false)],
    progress: { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } },
  } })
  expect(row('Qwen3 32B').cells[0]).toHaveTextContent('Downloading')
  expect(row('Qwen3 8B').cells[0]).toHaveTextContent('Download paused')
})

it('a double click in one tick deletes once', () => {
  const deleteModel = vi.fn(() => new Promise<void>(() => {}))
  renderView(<ModelFiles freeDiskGB={412} />, { looms: { diskUsage: [file(SMALL.id, 5)], deleteModel } })
  fireEvent.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  const confirm = screen.getByRole('button', { name: 'Delete model' })
  act(() => {
    fireEvent.click(confirm)
    fireEvent.click(confirm)
  })
  expect(deleteModel).toHaveBeenCalledOnce()
})

it('a failed delete is announced, moves the focus and re-probes', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const reprobe = vi.fn(async () => sampleProbe)
  const deleteModel = vi.fn().mockRejectedValueOnce({ code: 'error', message: 'disk' })
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { machine: { reprobe }, looms: { diskUsage: [file(SMALL.id, 5)], deleteModel } })
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  await user.click(screen.getByRole('button', { name: 'Delete model' }))
  expect(announce).toHaveBeenCalledWith('Couldn’t delete Qwen3 8B. Try again.')
  expect(announce).not.toHaveBeenCalledWith('Deleted Qwen3 8B')
  expect(reprobe).toHaveBeenCalledOnce()
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toHaveFocus()
})

it('an open confirm closes when its row goes, and stays closed when the file is back', async () => {
  const ui = (diskUsage: ModelFile[]) => <LoomsContext value={state({ diskUsage })}><ModelFiles freeDiskGB={412} /></LoomsContext>
  const { user, rerender } = renderView(ui([file(SMALL.id, 5)]))
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  rerender(ui([]))
  expect(screen.getByText('No models downloaded yet.')).toBeInTheDocument()
  rerender(ui([file(SMALL.id, 5)]))
  expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull()
})

it('a partial outside the catalogue is a partial', async () => {
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { looms: { diskUsage: [file('old-model-7b', 1.2, false)] } })
  expect(row('old-model-7b').cells[0]).toHaveTextContent(/^old-model-7bPartial download$/)
  expect(row('old-model-7b').cells[2]).toHaveTextContent(/^1\.2 GB$/)
  await user.click(screen.getByRole('button', { name: 'Delete old-model-7b' }))
  expect(screen.getByText('Delete this partial download of old-model-7b? A loom that needs it starts over.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Delete download' })).toBeInTheDocument()
})
