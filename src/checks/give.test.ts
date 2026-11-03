import { describe, expect, it } from 'vitest'
import {
  capacityNote, computeName, diskNeedGB, fairShareGB, feelsSlowAboveGB, freeGB, fullCopyFits,
  maxGiveForDisk, memoryBounds, seatsNote, sharePercent, suggestGive, usedGB,
} from './give'

describe('memoryBounds', () => {
  it('reaches the exact model size past the last half', () => {
    const b = memoryBounds({ limitGB: 27, memoryGB: 22.2 })
    expect(b.min).toBe(1)
    expect(b.max).toBe(22.2)
    expect(b.ok).toBe(true)
    expect(b.stops.slice(0, 3)).toEqual([1, 1.5, 2])
    expect(b.stops.slice(-2)).toEqual([22, 22.2])
  })

  it('caps at the limit when the model is bigger', () => {
    const b = memoryBounds({ limitGB: 27, memoryGB: 38 })
    expect(b.max).toBe(27)
    expect(b.ok).toBe(true)
    expect(b.stops.slice(-2)).toEqual([26.5, 27])
  })

  it('blocks a limit under 1 GB with no stops', () => {
    const b = memoryBounds({ limitGB: 0.8, memoryGB: 22.2 })
    expect(b.ok).toBe(false)
    expect(b.stops).toEqual([])
  })

  it('ends on a limit between two half stops', () => {
    expect(memoryBounds({ limitGB: 9.6, memoryGB: 22.2 }).stops.slice(-2)).toEqual([9.5, 9.6])
  })

  it('has one stop at exactly 1 GB and repeats no stop on a half', () => {
    expect(memoryBounds({ limitGB: 1, memoryGB: 22.2 })).toEqual({ min: 1, max: 1, stops: [1], ok: true })
    expect(memoryBounds({ limitGB: 10, memoryGB: 22.2 }).stops.slice(-2)).toEqual([9.5, 10])
  })

  it('never rounds a limit up past what the machine has', () => {
    const under = memoryBounds({ limitGB: 0.96, memoryGB: 22.2 })
    expect(under.ok).toBe(false)
    expect(under.stops).toEqual([])
    expect(memoryBounds({ limitGB: 9.66, memoryGB: 22.2 }).max).toBe(9.6)
  })
})

describe('freeGB', () => {
  it('is exact in tenths', () => { expect(freeGB(27, 23.3)).toBe(3.7) })
  it('never goes below 0', () => { expect(freeGB(27, 31)).toBe(0) })
})

describe('usedGB', () => {
  it('skips paused, closed and null', () => {
    expect(usedGB([
      { paused: false, closed: false, gb: 4.5 },
      { paused: true, closed: false, gb: 9 },
      { paused: false, closed: true, gb: 9 },
      { paused: false, closed: false, gb: null },
      { paused: false, closed: false, gb: 2.5 },
    ])).toBe(7)
  })
  it('sums in tenths', () => {
    expect(usedGB([{ paused: false, closed: false, gb: 0.1 }, { paused: false, closed: false, gb: 0.2 }])).toBe(0.3)
  })
  it('is 0 with no looms', () => { expect(usedGB([])).toBe(0) })
})

describe('suggestGive', () => {
  const s = (memoryGB: number, peersGB: number, machines: number, free: number, topGB: number) =>
    suggestGive({ memoryGB, peersGB, machines, freeGB: free, topGB })

  it.each([
    ['free', 22.2, 18, 3, 3.7, 22.2, 3.5],
    ['gap', 22.2, 0, 3, 27, 22.2, 22.2],
    ['gap', 22.2, 18, 11, 27, 22.2, 4.5],
    ['fair', 13.6, 16, 4, 26, 13.6, 3.5],
    ['floor', 22.2, 18, 3, 0.4, 22.2, 1],
    ['top', 38, 10, 2, 40, 22, 22],
  ] as const)('%s: (%d, %d, %d, %d, %d) gives %d', (why, memoryGB, peersGB, machines, free, topGB, gb) => {
    expect(s(memoryGB, peersGB, machines, free, topGB)).toEqual({ gb, why })
  })

  it('names the bound only when it cuts what is wanted', () => {
    expect(s(22.2, 18, 3, 7.5, 22.2)).toEqual({ gb: 7.5, why: 'fair' })
  })

  it('says top, not free, when free memory is past what the machine can give', () => {
    expect(s(38, 10, 2, 25, 22)).toEqual({ gb: 22, why: 'top' })
  })
})

describe('fairShareGB', () => {
  it('rounds the equal share up to a half', () => { expect(fairShareGB(22.2, 3, 22.2)).toBe(7.5) })
  it('stops at what the machine can give', () => { expect(fairShareGB(7.3, 2, 3)).toBe(3) })
  it('never goes under 1 GB', () => { expect(fairShareGB(7.3, 15, 27)).toBe(1) })
})

describe('sharePercent', () => {
  it.each([[2.5, 11], [18, 81], [22.2, 100]])('%d of 22.2 is %d%%', (give, pct) => {
    expect(sharePercent(give, 22.2)).toBe(pct)
  })
})

describe('seatsNote', () => {
  const note = (cap: number, memberCount: number, memoryGB: number, peersGB: number, giveGB: number) =>
    seatsNote({ cap, memberCount, memoryGB, peersGB, giveGB })

  it('one seat left and still short', () => {
    expect(note(3, 1, 22.2, 18, 2.5)).toBe('One seat left after you. The loom needs 1.7 GB more to start, and it can fill up and still be short.')
  })
  it('covers the gap', () => {
    expect(note(3, 1, 22.2, 18, 4.5)).toBe('With you the loom has all it needs.')
  })
  it('takes the last seat and still short', () => {
    expect(note(2, 1, 22.2, 18, 2.5)).toBe('You take the last seat. The loom still needs 1.7 GB to start.')
  })
  it('counts the seats left after you', () => {
    expect(note(5, 1, 22.2, 18, 2.5)).toBe('3 seats left after you. The loom needs 1.7 GB more to start, and it can fill up and still be short.')
  })
  it('float noise is not a gap', () => {
    expect(note(3, 1, 7.3, 6.1, 1.2)).toBe('With you the loom has all it needs.')
  })
  it('takes the last seat and covers the gap', () => {
    expect(note(2, 1, 22.2, 18, 4.5)).toBe('With you the loom has all it needs.')
  })
})

describe('capacityNote', () => {
  it('split short: the gap and the seats after you', () => {
    expect(capacityNote({ layout: 'split', giveGB: 18, memoryGB: 22.2, cap: 3 })).toBe('It starts when members bring 4.2 GB more. 2 seats left.')
  })
  it('split short with one seat left', () => {
    expect(capacityNote({ layout: 'split', giveGB: 18, memoryGB: 22.2, cap: 2 })).toBe('It starts when members bring 4.2 GB more. 1 seat left.')
  })
  it('split covered', () => {
    expect(capacityNote({ layout: 'split', giveGB: 22.2, memoryGB: 22.2, cap: 3 })).toBe('You cover the whole model. It runs on this machine until members join.')
  })
  it('copies', () => {
    expect(capacityNote({ layout: 'copies', giveGB: 18, memoryGB: 22.2, cap: 3 })).toBe('Every member holds a full copy, 22.2 GB. A machine that can’t hold it can’t join.')
  })
})

describe('fullCopyFits', () => {
  it('compares in tenths', () => {
    expect(fullCopyFits(27, 38)).toBe(false)
    expect(fullCopyFits(27, 27.4)).toBe(false)
    expect(fullCopyFits(7.3, 7.3)).toBe(true)
  })
})

describe('diskNeedGB', () => {
  const need = (network: 'lan' | 'internet', layout: 'split' | 'copies', sizeGB: number, give: number) =>
    diskNeedGB({ network, layout, sizeGB }, give)

  it('split internet: the file plus the pre-seeded cache, at most the file again', () => {
    expect(need('internet', 'split', 19, 2.5)).toBe(21.5)
    expect(need('internet', 'split', 19, 27)).toBe(38)
  })
  it('lan: the file only', () => { expect(need('lan', 'split', 25.1, 2.5)).toBe(25.1) })
  it('copies: the file only', () => { expect(need('internet', 'copies', 34.8, 2.5)).toBe(34.8) })
  it('prints no float noise', () => { expect(need('internet', 'split', 19.2, 2.5)).toBe(21.7) })
})

describe('maxGiveForDisk', () => {
  it('is what is left after the file', () => {
    expect(maxGiveForDisk({ freeDiskGB: 24, onDiskGB: 0, sizeGB: 19 })).toBe(5)
  })
  it('counts the file already here', () => {
    expect(maxGiveForDisk({ freeDiskGB: 5, onDiskGB: 19, sizeGB: 19 })).toBe(5)
  })
  it('never goes below 0', () => {
    expect(maxGiveForDisk({ freeDiskGB: 10, onDiskGB: 0, sizeGB: 19 })).toBe(0)
  })
})

describe('computeName', () => {
  it('names what the machine computes on', () => {
    expect(computeName({ gpuModel: null })).toBe('CPU')
    expect(computeName({ gpuModel: 'Apple M2 Pro' })).toBe('GPU')
  })
})

describe('feelsSlowAboveGB', () => {
  it('is 60% of RAM with no float noise', () => { expect(feelsSlowAboveGB(12)).toBe(7.2) })
})
