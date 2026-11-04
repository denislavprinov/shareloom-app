import { expect, it } from 'vitest'
import { Timestamp } from 'firebase/firestore'
import type { Loom, ModelConfig } from '../../data/types'
import type { ModelFile } from '../../ipc/commands'
import { internetPublic, lanPublic, models, privateLoom } from '../common/fixtures'
import type { MyLoom } from '../common/LoomsContext'
import { modelRows } from './modelRows'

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

it('one row per model, with its looms and the GB the catalogue shows', () => {
  expect(modelRows({
    diskUsage: [file(SMALL.id, 5.03)], progress: {},
    mine: [my(internetPublic, { runtime: run(internetPublic.id) }), my(privateLoom)],
  })).toEqual([{
    modelId: SMALL.id, name: 'Qwen3 8B', inCatalogue: true, bytes: 5.03 * GB, sizeText: '5 GB', state: 'ready',
    looms: [
      { id: internetPublic.id, name: 'Translators’ Guild', note: null },
      { id: privateLoom.id, name: 'Saturday Robotics Club', note: 'not on this machine' },
    ],
    inUseBy: ['Translators’ Guild'],
  }])
})
it('looms not synced here are named but don’t hold the file', () => {
  const closed = { ...internetPublic, status: 'closed' as const }
  const [r] = modelRows({ diskUsage: [file(SMALL.id, 5)], progress: {}, mine: [my(closed), my(privateLoom)] })
  expect(r.looms.map((l) => l.note)).toEqual(['closed', 'not on this machine'])
  expect(r.inUseBy).toEqual([])
})
it('a closed loom the core still reports is closed and holds the file', () => {
  const closed = { ...internetPublic, status: 'closed' as const }
  const [r] = modelRows({ diskUsage: [file(SMALL.id, 5)], progress: {}, mine: [my(closed, { runtime: run(closed.id) })] })
  expect(r.looms.map((l) => l.note)).toEqual(['closed'])
  expect(r.inUseBy).toEqual(['Translators’ Guild'])
})
it('a .gguf and a .part of one model are one row', () => {
  expect(modelRows({ diskUsage: [file(SMALL.id, 5), file(SMALL.id, 1, false)], progress: {}, mine: [] }))
    .toMatchObject([{ bytes: 6 * GB, state: 'ready' }])
})
it('a part no synced loom uses is partial', () => {
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress: {}, mine: [] }))
    .toMatchObject([{ state: 'partial', sizeText: '3.1 of 34.8 GB', inUseBy: [] }])
})
it('old progress of a model no loom here uses is ignored', () => {
  const progress = { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } }
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress, mine: [] })).toMatchObject([{ sizeText: '3.1 of 34.8 GB' }])
  expect(modelRows({ diskUsage: [], progress, mine: [] })).toEqual([])
})
it('progress of a model whose loom isn’t synced here is ignored', () => {
  const progress = { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } }
  const mine = [my(lanPublic)]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress, mine }))
    .toMatchObject([{ state: 'partial', sizeText: '3.1 of 34.8 GB', bytes: 3.1 * GB }])
  expect(modelRows({ diskUsage: [], progress, mine })).toEqual([])
})
it('a running download shows its progress, with or without a file yet', () => {
  const progress = { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } }
  const mine = [my(lanPublic, { runtime: run(lanPublic.id, 'downloading') })]
  const expected = [{ state: 'downloading', sizeText: '17.4 of 34.8 GB', bytes: 17.4 * GB, inUseBy: ['Kreuzberg Flatshare'] }]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress, mine })).toMatchObject(expected)
  expect(modelRows({ diskUsage: [], progress, mine })).toMatchObject(expected)
})
it('a worker serving while its copy downloads is downloading', () => {
  const progress = { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } }
  const mine = [my(lanPublic, { runtime: run(lanPublic.id, 'serving') })]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress, mine })).toMatchObject([{ state: 'downloading' }])
})
it('a loom reporting downloading before any progress is downloading', () => {
  const mine = [my(lanPublic, { runtime: run(lanPublic.id, 'downloading') })]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress: {}, mine }))
    .toMatchObject([{ state: 'downloading', sizeText: '3.1 of 34.8 GB', bytes: 3.1 * GB }])
})
it('a part held by a paused loom with no progress is paused', () => {
  const mine = [my(lanPublic, { runtime: run(lanPublic.id, 'paused') })]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress: {}, mine })).toMatchObject([{ state: 'paused', sizeText: '3.1 of 34.8 GB' }])
})
it('a failed download isn’t shown as running', () => {
  const progress = { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } }
  const mine = [my(lanPublic, { runtime: run(lanPublic.id, 'error') })]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress, mine }))
    .toMatchObject([{ state: 'paused', sizeText: '3.1 of 34.8 GB', bytes: 3.1 * GB }])
})
it('a complete file wins over progress below its total', () => {
  const progress = { [SMALL.id]: { bytes: 1 * GB, total: 5 * GB } }
  const mine = [my(internetPublic, { runtime: run(internetPublic.id, 'downloading') })]
  expect(modelRows({ diskUsage: [file(SMALL.id, 5)], progress, mine })).toMatchObject([{ state: 'ready', sizeText: '5 GB', bytes: 5 * GB }])
})
it('a file outside the catalogue goes under its ID', () => {
  expect(modelRows({ diskUsage: [file('old-model-7b', 4.4)], progress: {}, mine: [] }))
    .toMatchObject([{ name: 'old-model-7b', inCatalogue: false, sizeText: '4.4 GB', state: 'ready', looms: [] }])
})
it('a part outside the catalogue reads only its own GB', () => {
  expect(modelRows({ diskUsage: [file('old-model-7b', 1.2, false)], progress: {}, mine: [] }))
    .toMatchObject([{ name: 'old-model-7b', inCatalogue: false, sizeText: '1.2 GB', state: 'partial' }])
})
it('the CUDA pack and a finished download make no row', () => {
  const done = { bytes: 5 * GB, total: 5 * GB }
  const mine = [my(internetPublic, { runtime: run(internetPublic.id) })]
  expect(modelRows({ diskUsage: [], progress: { 'engine:cuda': { bytes: 1, total: 2 }, [SMALL.id]: done }, mine })).toEqual([])
})
it('a part never reads more than the model', () => {
  expect(modelRows({ diskUsage: [file(SMALL.id, 5.6, false)], progress: {}, mine: [] })).toMatchObject([{ sizeText: '5 of 5 GB' }])
})
it('rows go by name', () => {
  expect(modelRows({ diskUsage: [file(SMALL.id, 5), file('old-model-7b', 4.4)], progress: {}, mine: [] }).map((r) => r.name))
    .toEqual(['old-model-7b', 'Qwen3 8B'])
})
