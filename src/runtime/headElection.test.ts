import { describe, expect, it } from 'vitest'
import type { Head, Presence } from '../data/types'
import { decideHead, formerIsBack, NEW_HEAD_MEMORY, observeHead, type HeadAction, type HeadMemory } from './headElection'

const ME = 'm-me'

const p = (givenMemoryGB: number, over: Partial<Presence> = {}): Presence => ({
  uid: 'u-x', state: 'serving', load: 0.2, givenMemoryGB, layers: null, nodeAddr: null, lastSeen: 1, ...over,
})
const headOf = (machineId: string): Head => ({ machineId, uid: 'u-x', since: 1 })

type Input = Parameters<typeof decideHead>[0]
const input = (over: Partial<Input> = {}): Input => ({
  loom: { network: 'lan', layout: 'split' }, machineId: ME, myState: 'serving', myGivenGB: 20, head: null,
  presence: { [ME]: p(20), 'm-small': p(10) },
  modelMemoryGB: null, myLoad: 0, handedOver: false, raisedPast: false, formerBack: false, failedHeads: new Map(),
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

it('copies internet looms never elect; split internet looms do', () => {
  const copies = { network: 'internet', layout: 'copies' } as const
  expect(decideHead(input({ loom: copies }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ loom: copies, head: headOf('m-gone') }))).toEqual({ kind: 'none' })
  expect(decideHead(input({ loom: copies, myState: 'paused', head: headOf(ME) }))).toEqual({ kind: 'none' })   // today's third row: a copies holder never releases
  expect(decideHead(input({ loom: { network: 'internet', layout: 'split' } }))).toEqual({ kind: 'claim' })
})

const small = (over: Partial<Input> = {}) => input({
  loom: { network: 'internet', layout: 'split' }, myState: 'idle', myGivenGB: 9.6, head: headOf(ME), modelMemoryGB: 22.2,
  presence: { [ME]: p(9.6, { state: 'idle' }), 'm-big': p(22.2, { state: 'idle' }) }, ...over,
})

it('a split internet head that can’t hold the model hands over while it isn’t serving, to whoever gives more', () => {
  expect(decideHead(small())).toEqual({ kind: 'hand-over' })                         // exactly the model's memory covers
  expect(decideHead(small({ myState: 'loading' }))).toEqual({ kind: 'hand-over' })   // a reload is paid anyway
  expect(decideHead(small({ presence: { [ME]: p(9.6), 'm-big': p(16) } }))).toEqual({ kind: 'hand-over' })   // gives more, doesn't cover
})

it('a split internet head keeps the claim otherwise', () => {
  expect(decideHead(small({ myState: 'serving' }))).toEqual({ kind: 'none' })        // a covering member came online: no reload for everyone
  expect(decideHead(small({ myGivenGB: 22.2 }))).toEqual({ kind: 'none' })           // the head holds it
  expect(decideHead(small({ presence: { [ME]: p(9.6), 'm-big': p(9.6) } }))).toEqual({ kind: 'none' })   // nobody gives more
  for (const state of ['paused', 'downloading'] as const) {
    expect(decideHead(small({ presence: { [ME]: p(9.6), 'm-big': p(22.2, { state }) } }))).toEqual({ kind: 'none' })
  }
  expect(decideHead(small({ handedOver: true }))).toEqual({ kind: 'none' })          // once per term
  expect(decideHead(small({ failedHeads: new Map([['m-big', 22.2]]) }))).toEqual({ kind: 'none' })   // its term never served
  expect(decideHead(small({ modelMemoryGB: null }))).toEqual({ kind: 'none' })
  expect(decideHead(small({ loom: { network: 'lan', layout: 'split' } }))).toEqual({ kind: 'none' })   // lan unchanged
})

it('a serving head hands over while idle when a member raised past the model, or its former head is back', () => {
  const serving = { myState: 'serving' } as const
  expect(decideHead(small({ ...serving, raisedPast: true }))).toEqual({ kind: 'hand-over' })
  expect(decideHead(small({ ...serving, raisedPast: true, myLoad: 0.2 }))).toEqual({ kind: 'none' })
  expect(decideHead(small({ ...serving, formerBack: true }))).toEqual({ kind: 'hand-over' })
  expect(decideHead(small({ ...serving, formerBack: true, myLoad: 0.2 }))).toEqual({ kind: 'none' })
  expect(decideHead(small({ ...serving, formerBack: true, myGivenGB: 22.2 }))).toEqual({ kind: 'none' })   // it holds the model: nothing to gain
})

it('a head that handed over waits longer before it claims again', () => {
  expect(decideHead(small({ head: null, handedOver: true }))).toEqual({ kind: 'claim-after', ms: 15000 })
  expect(decideHead(small({ head: null }))).toEqual({ kind: 'claim-after', ms: 3000 })
})

it('a head in error releases', () => {
  expect(decideHead(input({ myState: 'error', head: headOf(ME) }))).toEqual({ kind: 'release' })
})

describe('observeHead', () => {
  const see = (mem: HeadMemory, others: Record<string, Presence>, over: { head?: Head | null; myGivenGB?: number } = {}, now = 1000) =>
    observeHead(mem, { machineId: ME, head: headOf(ME), presence: { [ME]: p(9.6), ...others }, modelMemoryGB: 22.2, myGivenGB: 9.6, ...over }, now)

  it('a raise is a member seen below the model that now covers it; anything else is an arrival', () => {
    const below = see(NEW_HEAD_MEMORY, { 'm-big': p(9.6) })
    expect(below.raised).toBe(false)
    expect(see(below, { 'm-big': p(22.2) }).raised).toBe(true)
    expect(see(NEW_HEAD_MEMORY, { 'm-big': p(22.2) }).raised).toBe(false)     // first seen covering
    expect(see(see(below, {}), { 'm-big': p(22.2) }).raised).toBe(false)      // gone, then back covering
  })

  it('another machine holding the head starts a new term', () => {
    const mine = { ...NEW_HEAD_MEMORY, raised: true, handedOver: true, backSince: 5 }
    expect(see(mine, { 'm-big': p(22.2) }, { head: headOf('m-big') }))
      .toMatchObject({ former: 'm-big', raised: false, handedOver: false, backSince: null })
  })

  it('a former head is back only when it covers the model alone, after 2 minutes', () => {
    const held = { ...NEW_HEAD_MEMORY, former: 'm-big' }
    const back = see(held, { 'm-big': p(22.2) })
    expect(back.backSince).toBe(1000)
    expect(see(back, { 'm-big': p(22.2) }, {}, 2000).backSince).toBe(1000)
    expect(formerIsBack(back, 120_999)).toBe(false)
    expect(formerIsBack(back, 121_000)).toBe(true)
    expect(see(held, { 'm-big': p(16) }).backSince).toBeNull()                // gives more, doesn't cover
    expect(see(back, {}).backSince).toBeNull()                                // gone again
  })

  it('a term that never showed serving is failed, until that machine serves or its given changes', () => {
    const term = see(NEW_HEAD_MEMORY, { 'm-big': p(22.2, { state: 'loading' }) }, { head: headOf('m-big') })
    const failed = see(term, { 'm-big': p(22.2, { state: 'idle' }) }, { head: null })
    expect(failed.failed.has('m-big')).toBe(true)
    expect(see(failed, { 'm-big': p(22.2, { state: 'serving' }) }, { head: null }).failed.has('m-big')).toBe(false)
    expect(see(failed, { 'm-big': p(24, { state: 'idle' }) }, { head: null }).failed.has('m-big')).toBe(false)
    const served = see(term, { 'm-big': p(22.2, { state: 'serving' }) }, { head: headOf('m-big') })
    expect(see(served, { 'm-big': p(22.2, { state: 'idle' }) }, { head: null }).failed.has('m-big')).toBe(false)
  })

  it('a failed machine neither raises nor comes back', () => {
    const failed = { ...NEW_HEAD_MEMORY, below: new Set(['m-big']), former: 'm-big', failed: new Map([['m-big', 22.2]]) }
    expect(see(failed, { 'm-big': p(22.2, { state: 'idle' }) })).toMatchObject({ raised: false, backSince: null })
  })

  it('a raise lapses when nobody covers any more, so the head never releases to nobody', () => {
    const raised = see(see(NEW_HEAD_MEMORY, { 'm-big': p(9.6) }), { 'm-big': p(22.2) })
    expect(raised.raised).toBe(true)
    expect(see(raised, { 'm-big': p(22.2) }).raised).toBe(true)                 // it stays until the head goes idle
    expect(see(raised, {}).raised).toBe(false)                                  // gone
    expect(see(raised, { 'm-big': p(9.6) }).raised).toBe(false)                 // lowered again
    expect(see(raised, { 'm-big': p(22.2, { state: 'paused' }) }).raised).toBe(false)
  })

  it('neither a raise nor a former head counts while this machine holds the model', () => {
    const below = see(NEW_HEAD_MEMORY, { 'm-big': p(9.6) })
    expect(see(below, { 'm-big': p(22.2) }, { myGivenGB: 22.2 }).raised).toBe(false)
    expect(see({ ...NEW_HEAD_MEMORY, former: 'm-big' }, { 'm-big': p(22.2) }, { myGivenGB: 22.2 }).backSince).toBeNull()
  })

  it('each term of a machine reads serving afresh', () => {
    const served = see(NEW_HEAD_MEMORY, { 'm-big': p(22.2) }, { head: headOf('m-big') })
    const ended = see(served, { 'm-big': p(22.2, { state: 'idle' }) }, { head: null })
    const again = see(ended, { 'm-big': p(22.2, { state: 'loading' }) }, { head: headOf('m-big') })
    expect(see(again, { 'm-big': p(22.2, { state: 'idle' }) }, { head: null }).failed.get('m-big')).toBe(22.2)
  })

  it('a hand-over isn’t spent again on a holder that hasn’t shown serving', () => {
    const mine = { ...NEW_HEAD_MEMORY, handedOver: true }
    const loading = see(mine, { 'm-mid': p(16, { state: 'loading' }) }, { head: headOf('m-mid') })
    expect(loading.handedOver).toBe(true)
    expect(see(loading, { 'm-mid': p(16) }, { head: headOf('m-mid') }).handedOver).toBe(false)
  })

  describe('a worker that claims still shows its worker `serving` until its next write', () => {
    const claimedAt = (since: number): Head => ({ ...headOf('m-big'), since })
    const stale = { 'm-big': p(22.2, { lastSeen: 40 }) }
    const fresh = { 'm-big': p(22.2, { lastSeen: 50 }) }   // the same server time as the claim counts

    it('a holder’s `serving` counts only when published after its claim', () => {
      const mine = { ...NEW_HEAD_MEMORY, handedOver: true }
      const before = see(mine, stale, { head: claimedAt(50) })
      expect(before).toMatchObject({ formerServed: false, handedOver: true })
      expect(see(before, fresh, { head: claimedAt(50) })).toMatchObject({ formerServed: true, handedOver: false })
    })

    it('its failed term enters `failed` and stays, until it publishes `serving` again', () => {
      const failed = see(see(NEW_HEAD_MEMORY, stale, { head: claimedAt(50) }), stale, { head: null })
      expect(failed.failed.get('m-big')).toBe(22.2)
      expect(see(failed, stale, { head: null }).failed.has('m-big')).toBe(true)
      expect(see(failed, stale).failed.has('m-big')).toBe(true)                                     // and the head is this machine's now
      expect(see(failed, { 'm-big': p(22.2, { state: 'idle', lastSeen: 60 }) }, { head: null }).failed.has('m-big')).toBe(true)
      expect(see(failed, fresh, { head: null }).failed.has('m-big')).toBe(false)
    })

    it('a term that published `serving` after its claim isn’t failed, whichever snapshot reads it', () => {
      const term = see(NEW_HEAD_MEMORY, stale, { head: claimedAt(50) })
      expect(see(see(term, fresh, { head: claimedAt(50) }), stale, { head: null }).failed.has('m-big')).toBe(false)
      expect(see(term, fresh, { head: null }).failed.has('m-big')).toBe(false)                      // the head feed fired first
    })
  })
})

describe('a member that looks able and never claims doesn’t bounce the head between the others', () => {
  // m-big reads idle, as a published `error` does, and never claims. Each real machine decides from its own memory.
  // Nothing new is published in the run: a machine's next write can wait up to 60 s (`PRESENCE_MIN_INTERVAL_MS`).
  const play = (a: Partial<Presence>, b: Partial<Presence>) => {
    const presence = { 'm-a': p(9.6, a), 'm-b': p(16, b), 'm-big': p(22.2, { state: 'idle' }) }
    const machines = ['m-a', 'm-b']
    const memory = new Map(machines.map((machineId) => [machineId, NEW_HEAD_MEMORY]))
    let clock = 1
    let head: Head | null = { ...headOf('m-a'), since: clock }
    const decideOn = (machineId: string) => {
      const seen = {
        loom: { network: 'internet', layout: 'split' }, machineId, myState: 'idle', myGivenGB: presence[machineId as 'm-a'].givenMemoryGB,
        head, presence, modelMemoryGB: 22.2, myLoad: 0,
      } as const
      const mem = observeHead(memory.get(machineId) ?? NEW_HEAD_MEMORY, seen, 0)
      memory.set(machineId, mem)
      return decideHead({ ...seen, handedOver: mem.handedOver, raisedPast: mem.raised, formerBack: false, failedHeads: mem.failed })
    }

    let handOvers = 0
    let settled = false
    for (let step = 0; step < 40 && !settled; step++) {
      const actions: HeadAction[] = machines.map(decideOn)
      if (head === null) {
        // The shortest wait claims first.
        const waits = actions.map((action): number => (action.kind === 'claim-after' ? action.ms : 0))
        clock += 1
        head = { ...headOf(machines[waits.indexOf(Math.min(...waits))]), since: clock }
      } else if (actions[machines.indexOf(head.machineId)].kind === 'hand-over') {
        const mem = memory.get(head.machineId) ?? NEW_HEAD_MEMORY
        memory.set(head.machineId, { ...mem, handedOver: true })
        handOvers += 1
        head = null
      } else {
        settled = true
      }
    }
    return { settled, handOvers }
  }

  const idle = { state: 'idle' } as const
  const worker = { state: 'serving', lastSeen: 0 } as const   // published before any claim here

  it('with nobody published as serving: once per machine', () => {
    expect(play(idle, idle)).toEqual({ settled: true, handOvers: 2 })
  })

  it('with a worker’s `serving` still published when it claims', () => {
    expect(play(idle, worker)).toEqual({ settled: true, handOvers: 2 })
  })

  it('with both still published as serving', () => {
    expect(play(worker, worker)).toEqual({ settled: true, handOvers: 2 })
  })
})
