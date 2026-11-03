import { describe, expect, it } from 'vitest'
import type { Presence, PresenceState } from '../../data/types'
import { cpu16, nvidia } from './fixtures'
import { combBars, givesText, heroSide, isReady, layerShareGB, loomMemoryState, machineMemory, ringPct, shareBars } from './loomState'

const giver = (givenGB: number | null, ready = true) => ({ givenGB, ready })
const split = (needGB: number, memberCount: number, cap: number, givers: ReturnType<typeof giver>[]) =>
  loomMemoryState({ layout: 'split', needGB, memberCount, cap, givers })

describe('isReady', () => {
  const at = (state: PresenceState): Presence => ({ uid: 'u', state, load: 0, givenMemoryGB: 1, layers: null, nodeAddr: null, lastSeen: 1 })

  it.each<[string, Presence | undefined, boolean]>([
    ['no presence', undefined, false],
    ['downloading', at('downloading'), false],
    ['paused', at('paused'), false],
    ['serving', at('serving'), true],
    ['loading', at('loading'), true],
    ['idle', at('idle'), true],
  ])('%s', (_name, presence, ready) => {
    expect(isReady(presence)).toBe(ready)
  })
})

describe('loomMemoryState', () => {
  it('every seat taken and still short: short-full', () => {
    expect(split(22.2, 5, 5, [giver(18), giver(1.5), giver(1.5)])).toEqual({
      given: 21, ready: 21, need: 22.2, shortBy: 1.2, readyShortBy: 1.2, seatsFull: true, state: 'short-full', label: 'Waiting for 1.2 GB',
    })
  })

  it('a free seat and short: short', () => {
    expect(split(22.2, 1, 3, [giver(18)])).toEqual({
      given: 18, ready: 18, need: 22.2, shortBy: 4.2, readyShortBy: 4.2, seatsFull: false, state: 'short', label: 'Waiting for 4.2 GB',
    })
  })

  it('given covers the need: enough, no label', () => {
    expect(split(22.2, 3, 5, [giver(22.2)])).toEqual({
      given: 22.2, ready: 22.2, need: 22.2, shortBy: 0, readyShortBy: 0, seatsFull: false, state: 'enough', label: null,
    })
  })

  it('given covers it but the machines online don’t: waiting-online, by what’s missing online', () => {
    expect(split(22.2, 3, 5, [giver(18), giver(18, false)])).toEqual({
      given: 36, ready: 18, need: 22.2, shortBy: 0, readyShortBy: 4.2, seatsFull: false, state: 'waiting-online', label: 'Waiting for 4.2 GB',
    })
  })

  it('short with a giver offline: the label is what nobody has given, the online figure stays apart', () => {
    const s = split(22.2, 3, 3, [giver(18), giver(1.5), giver(1.5, false)])
    expect(s).toMatchObject({ given: 21, ready: 19.5, shortBy: 1.2, readyShortBy: 2.7, state: 'short-full', label: 'Waiting for 1.2 GB' })
  })

  it('copies: never short, no label, whatever is given', () => {
    expect(loomMemoryState({ layout: 'copies', needGB: 7.3, memberCount: 2, cap: 10, givers: [giver(null), giver(null)] })).toEqual({
      given: 0, ready: 0, need: 7.3, shortBy: 0, readyShortBy: 0, seatsFull: false, state: 'copies', label: null,
    })
    expect(loomMemoryState({ layout: 'copies', needGB: 7.3, memberCount: 2, cap: 2, givers: [giver(7.3), giver(7.3, false)] }))
      .toMatchObject({ given: 14.6, ready: 7.3, seatsFull: true, state: 'copies', label: null })
  })

  it('legacy null givers count 0', () => {
    expect(split(22.2, 3, 5, [giver(18), giver(null), giver(null, false)]))
      .toMatchObject({ given: 18, ready: 18, shortBy: 4.2, state: 'short' })
    expect(split(22.2, 1, 5, [giver(null)])).toMatchObject({ given: 0, ready: 0, shortBy: 22.2, label: 'Waiting for 22.2 GB' })
  })

  it('sums in tenths: float noise neither shorts a loom nor prints', () => {
    // 0.7 + 0.1 is 0.7999999999999999, which raw floats read as short of 0.8.
    expect(split(0.8, 2, 5, [giver(0.7), giver(0.1)])).toMatchObject({ given: 0.8, shortBy: 0, readyShortBy: 0, state: 'enough', label: null })
    // 7.3 - 6.1 is 1.2000000000000002, 0.1 + 0.2 is 0.30000000000000004.
    expect(split(7.3, 1, 5, [giver(6.1)])).toMatchObject({ shortBy: 1.2, label: 'Waiting for 1.2 GB' })
    expect(split(1, 2, 5, [giver(0.1), giver(0.2)])).toMatchObject({ given: 0.3, shortBy: 0.7, label: 'Waiting for 0.7 GB' })
  })

  it('seats: a cap lowered below the members is full too', () => {
    expect(split(22.2, 4, 5, [giver(1)]).seatsFull).toBe(false)
    expect(split(22.2, 5, 5, [giver(1)]).seatsFull).toBe(true)
    expect(split(22.2, 6, 5, [giver(1)])).toMatchObject({ seatsFull: true, state: 'short-full' })
  })

  it('no givers at all is short by the whole need', () => {
    expect(split(22.2, 0, 5, [])).toMatchObject({ given: 0, ready: 0, shortBy: 22.2, readyShortBy: 22.2, state: 'short' })
  })
})

describe('ringPct', () => {
  it.each([
    [21, 22.2, 95],
    [11, 12, 92],
    [846, 11236, 8],
    [57, 38, 100],
    [0, 0, 0],
    [5, 0, 0],
  ])('%d of %d is %d', (value, max, pct) => {
    expect(ringPct(value, max)).toBe(pct)
  })
})

describe('heroSide', () => {
  it.each<[string, Parameters<typeof heroSide>[0], ReturnType<typeof heroSide>]>([
    ['copies', { layout: 'copies', placed: false, short: false }, 'share-rings'],
    ['copies, even short', { layout: 'copies', placed: true, short: true }, 'share-rings'],
    ['split short', { layout: 'split', placed: false, short: true }, 'memory-rings'],
    ['split short, even placed', { layout: 'split', placed: true, short: true }, 'memory-rings'],
    ['split placed', { layout: 'split', placed: true, short: false }, 'comb'],
    ['split neither', { layout: 'split', placed: false, short: false }, 'memory-rings'],
  ])('%s', (_name, input, side) => {
    expect(heroSide(input)).toBe(side)
  })
})

describe('layerShareGB', () => {
  const qwen = { sizeGB: 34.8, layers: 64 }

  it('takes a share of the file by inclusive range', () => {
    expect(layerShareGB([0, 15], qwen)).toBe(8.7)
  })

  it('prints in tenths, as the artboard’s Layers column does', () => {
    expect(layerShareGB([16, 29], qwen)).toBe(7.6)
    expect(layerShareGB([30, 47], qwen)).toBe(9.8)
    expect(layerShareGB([48, 57], qwen)).toBe(5.4)
    expect(layerShareGB([58, 63], qwen)).toBe(3.3)
  })

  it('a one-layer range counts that layer', () => {
    expect(layerShareGB([7, 7], { sizeGB: 6.4, layers: 64 })).toBe(0.1)
  })
})

describe('combBars', () => {
  const five = [
    { machineId: 'you', layers: [0, 15] as [number, number] },
    { machineId: 'jonas', layers: [16, 29] as [number, number] },
    { machineId: 'lea', layers: [30, 47] as [number, number] },
    { machineId: 'priya', layers: [48, 57] as [number, number] },
    { machineId: 'tomas', layers: [58, 63] as [number, number] },
  ]

  it('one bar per layer, the height per machine', () => {
    const bars = combBars(64, five, 'you')
    expect(bars).toHaveLength(64)
    expect(bars.map((b) => b.height)).toEqual([
      ...Array<number>(16).fill(92), ...Array<number>(14).fill(84), ...Array<number>(18).fill(100), ...Array<number>(10).fill(68), ...Array<number>(6).fill(52),
    ])
  })

  it('on for my layers, first at each holder’s first layer except bar 0', () => {
    const bars = combBars(4, [{ machineId: 'a', layers: [0, 1] }, { machineId: 'b', layers: [2, 3] }], 'b')
    expect(bars.map((b) => b.on)).toEqual([false, false, true, true])
    expect(bars.map((b) => b.first)).toEqual([false, false, true, false])
  })

  it('holders in any order', () => {
    const bars = combBars(4, [{ machineId: 'b', layers: [2, 3] }, { machineId: 'a', layers: [0, 1] }], 'a')
    expect(bars.map((b) => b.on)).toEqual([true, true, false, false])
    expect(bars.map((b) => b.first)).toEqual([false, false, true, false])
  })

  it('a layer nobody holds is the shortest bar, off and no start', () => {
    expect(combBars(3, [{ machineId: 'a', layers: [0, 0] }, { machineId: 'b', layers: [2, 2] }], 'a')).toEqual([
      { height: 100, on: true, first: false },
      { height: 28, on: false, first: false },
      { height: 100, on: false, first: true },
    ])
  })

  it('no holders never reaches the style as NaN', () => {
    expect(combBars(2, [], 'a')).toEqual([{ height: 28, on: false, first: false }, { height: 28, on: false, first: false }])
  })
})

describe('shareBars', () => {
  const member = (i: number, served: number, you = false) => ({ key: `m${i}`, label: you ? 'You' : `M${i}`, served, you })
  const many = (n: number, served: (i: number) => number, youAt: number) =>
    Array.from({ length: n }, (_, i) => member(i, served(i), i === youAt))

  it('largest first, each pct of the day’s total, on for You', () => {
    expect(shareBars([member(0, 30), member(1, 10, true), member(2, 60)])).toEqual([
      { key: 'm2', label: 'M2', pct: 60, on: false },
      { key: 'm0', label: 'M0', pct: 30, on: false },
      { key: 'm1', label: 'You', pct: 10, on: true },
    ])
  })

  it('12 members need no Others', () => {
    const bars = shareBars(many(12, (i) => 12 - i, 0))
    expect(bars).toHaveLength(12)
    expect(bars.some((b) => b.label === 'Others')).toBe(false)
  })

  it('more than 12: the top 12 plus Others, which holds the rest', () => {
    const bars = shareBars(many(14, () => 10, 0))
    expect(bars).toHaveLength(13)
    expect(bars[12]).toEqual({ key: 'others', label: 'Others', pct: ringPct(20, 140), on: false })
  })

  it('more than 12: You shows even with the fewest served, and leaves Others', () => {
    const bars = shareBars(many(14, (i) => (i === 13 ? 1 : 100 - i), 13))
    expect(bars).toHaveLength(13)
    // M0 to M12 serve 100 down to 88, 1222 in all, and You 1.
    expect(bars.filter((b) => b.on)).toEqual([{ key: 'm13', label: 'You', pct: 0, on: true }])
    expect(bars[11]?.label).toBe('You')
    // M11 and M12 (89 + 88) fold into Others to make room; You isn't counted in it as well.
    expect(bars[12]).toEqual({ key: 'others', label: 'Others', pct: 14, on: false })
    expect(bars.map((b) => b.key)).not.toContain('m11')
  })

  it('zero served: every pct 0, You still shown', () => {
    const bars = shareBars(many(14, () => 0, 13))
    expect(bars).toHaveLength(13)
    expect(bars.every((b) => b.pct === 0)).toBe(true)
    expect(bars.find((b) => b.on)?.label).toBe('You')
  })

  it('takes another max', () => {
    expect(shareBars(many(4, (i) => 4 - i, 1), 2).map((b) => b.label)).toEqual(['M0', 'You', 'Others'])
  })
})

describe('givesText', () => {
  it('names the GPU on a machine with one', () => {
    expect(givesText({ givenMemoryGB: 9, computePct: 80, machine: nvidia })).toEqual({ gb: '9 GB', compute: '80% of the GPU' })
  })

  it('no GPU reads the CPU', () => {
    expect(givesText({ givenMemoryGB: 8.5, computePct: 50, machine: cpu16 })).toEqual({ gb: '8.5 GB', compute: '50% of the CPU' })
  })

  it('legacy has nothing to show', () => {
    expect(givesText({ machine: nvidia })).toBeNull()
  })
})

describe('machineMemory', () => {
  const loom = (name: string, gb: number | null, flags: { running?: boolean; paused?: boolean; waiting?: boolean }) =>
    ({ name, gb, running: false, paused: false, waiting: false, ...flags })

  it('used sums everything not paused, so Over can show', () => {
    expect(machineMemory([loom('A', 23.3, { running: true }), loom('B', 7.7, { waiting: true }), loom('C', 9, { paused: true })], 27)).toEqual({
      used: 31, left: 0, overBy: 4, running: ['A'], paused: ['C'], waiting: ['B'],
    })
  })

  it('under the limit: what’s left, in tenths', () => {
    // 11.8 - 10.6 is 1.200000000000001.
    expect(machineMemory([loom('A', 10.6, { running: true })], 11.8)).toEqual({
      used: 10.6, left: 1.2, overBy: 0, running: ['A'], paused: [], waiting: [],
    })
  })

  it('exactly at the limit is neither left nor over', () => {
    expect(machineMemory([loom('A', 0.7, {}), loom('B', 0.1, {})], 0.8)).toMatchObject({ used: 0.8, left: 0, overBy: 0 })
  })

  it('a loom with no amount takes no room, and still lists', () => {
    expect(machineMemory([loom('A', null, { running: true })], 27)).toEqual({ used: 0, left: 27, overBy: 0, running: ['A'], paused: [], waiting: [] })
  })

  it('paused wins over a runtime that hasn’t caught up', () => {
    expect(machineMemory([loom('A', 5, { paused: true, running: true }), loom('B', 5, { paused: true, waiting: true })], 27)).toEqual({
      used: 0, left: 27, overBy: 0, running: [], paused: ['A', 'B'], waiting: [],
    })
  })
})
