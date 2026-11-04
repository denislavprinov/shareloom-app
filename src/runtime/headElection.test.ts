import { expect, it } from 'vitest'
import type { Head, Presence } from '../data/types'
import { decideHead } from './headElection'

const ME = 'm-me'

const p = (givenMemoryGB: number, over: Partial<Presence> = {}): Presence => ({
  uid: 'u-x', state: 'serving', load: 0.2, givenMemoryGB, layers: null, nodeAddr: null, lastSeen: 1, ...over,
})
const headOf = (machineId: string): Head => ({ machineId, uid: 'u-x', since: 1 })

type Input = Parameters<typeof decideHead>[0]
const input = (over: Partial<Input> = {}): Input => ({
  loom: { network: 'lan', layout: 'split' }, machineId: ME, myState: 'serving', myGivenGB: 20, head: null,
  presence: { [ME]: p(20), 'm-small': p(10) }, givens: {},
  ...over,
})

it('claims now when empty and top candidate', () => {
  expect(decideHead(input())).toEqual({ kind: 'claim' })
  // Others that are no candidates don't count, however much they give.
  expect(decideHead(input({
    presence: { [ME]: p(20), 'm-paused': p(64, { state: 'paused' }), 'm-dl': p(64, { state: 'downloading' }), 'm-zero': p(0, { state: 'idle' }) },
  }))).toEqual({ kind: 'claim' })
})

it('waits 3 s when empty and not top', () => {
  expect(decideHead(input({ presence: { [ME]: p(20), 'm-big': p(24) } }))).toEqual({ kind: 'claim-after', ms: 3000 })
  expect(decideHead(input({ presence: { [ME]: p(20), 'm-big': p(24, { state: 'loading' }) } }))).toEqual({ kind: 'claim-after', ms: 3000 })
  expect(decideHead(input({ presence: { [ME]: p(20), 'm-big': p(24, { state: 'idle' }) } }))).toEqual({ kind: 'claim-after', ms: 3000 })
})

it('tie-breaks by lowest machineId', () => {
  expect(decideHead(input({ machineId: 'm-a', presence: { 'm-a': p(20), 'm-b': p(20) } }))).toEqual({ kind: 'claim' })
  expect(decideHead(input({ machineId: 'm-b', presence: { 'm-a': p(20), 'm-b': p(20) } }))).toEqual({ kind: 'claim-after', ms: 3000 })
})

it('none when holder online', () => {
  expect(decideHead(input({ head: headOf('m-small') }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ head: headOf(ME) }))).toEqual({ kind: 'none' })   // I hold it and still serve
  // A holder that is online but no longer a candidate releases it itself.
  expect(decideHead(input({ head: headOf('m-small'), presence: { [ME]: p(20), 'm-small': p(10, { state: 'paused' }) } })))
    .toEqual({ kind: 'none' })
})

it('claims when holder presence missing', () => {
  expect(decideHead(input({ head: headOf('m-gone') }))).toEqual({ kind: 'claim' })
  expect(decideHead(input({ head: headOf('m-gone'), presence: { [ME]: p(20), 'm-big': p(24) } }))).toEqual({ kind: 'claim-after', ms: 3000 })
})

it('does not claim before my own presence exists', () => {
  expect(decideHead(input({ presence: { 'm-small': p(10) } }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ presence: {} }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ head: headOf('m-gone'), presence: { 'm-small': p(10) } }))).toEqual({ kind: 'none' })
})

it('releases when I am head and paused or downloading', () => {
  for (const myState of ['paused', 'downloading'] as const) {
    expect(decideHead(input({ myState, head: headOf(ME), presence: { [ME]: p(20, { state: myState }), 'm-small': p(10) } })))
      .toEqual({ kind: 'release' })
  }
  // My presence went away (stopped writer): not a candidate any more either.
  expect(decideHead(input({ head: headOf(ME), presence: { 'm-small': p(10) } }))).toEqual({ kind: 'release' })
})

it('not a candidate when downloading, paused or error', () => {
  for (const myState of ['downloading', 'paused', 'error'] as const) {
    expect(decideHead(input({ myState }))).toEqual({ kind: 'none' })
    expect(decideHead(input({ myState, head: headOf('m-gone') }))).toEqual({ kind: 'none' })
  }
  expect(decideHead(input({ myState: null }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ myGivenGB: 0 }))).toEqual({ kind: 'none' })
})

it('head election reads the member amount over presence', () => {
  // Presence says the peer gives more; the approved amount says less, and the other way round.
  expect(decideHead(input({ presence: { [ME]: p(20), 'm-big': p(24) }, givens: { 'm-big': 10 } }))).toEqual({ kind: 'claim' })
  expect(decideHead(input({ presence: { [ME]: p(20), 'm-small': p(10) }, givens: { 'm-small': 30 } }))).toEqual({ kind: 'claim-after', ms: 3000 })
  // The tie is on the amount too.
  expect(decideHead(input({ machineId: 'm-b', myGivenGB: 20, presence: { 'm-b': p(20), 'm-a': p(5) }, givens: { 'm-a': 20 } }))).toEqual({ kind: 'claim-after', ms: 3000 })
  expect(decideHead(input({ machineId: 'm-a', myGivenGB: 20, presence: { 'm-a': p(20), 'm-b': p(5) }, givens: { 'm-b': 20 } }))).toEqual({ kind: 'claim' })
  // A legacy peer (null, or no entry) falls back to presence; an entry for a machine with no presence isn't a candidate.
  expect(decideHead(input({ presence: { [ME]: p(20), 'm-big': p(24) }, givens: { 'm-big': null } }))).toEqual({ kind: 'claim-after', ms: 3000 })
  expect(decideHead(input({ presence: { [ME]: p(20) }, givens: { 'm-gone': 64 } }))).toEqual({ kind: 'claim' })
  // A paused peer stays out, whatever it was approved for.
  expect(decideHead(input({ presence: { [ME]: p(20), 'm-paused': p(5, { state: 'paused' }) }, givens: { 'm-paused': 64 } }))).toEqual({ kind: 'claim' })
})

it('copies internet looms never elect; split internet looms do', () => {
  const copies = { network: 'internet', layout: 'copies' } as const
  expect(decideHead(input({ loom: copies }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ loom: copies, head: headOf('m-gone') }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ loom: copies, myState: 'paused', head: headOf(ME) }))).toEqual({ kind: 'none' })   // today's third row: a copies holder never releases
  expect(decideHead(input({ loom: { network: 'internet', layout: 'split' } }))).toEqual({ kind: 'claim' })
})
