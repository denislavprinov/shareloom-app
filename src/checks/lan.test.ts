import { describe, expect, it } from 'vitest'
import type { LanBeacon } from '../ipc/commands'
import { beaconsFor, publicLoomIdsSeen } from './lan'
import { loomKey } from './loomId'

const beacon = (b: Partial<LanBeacon>): LanBeacon => ({
  loomKey: '008e684d57595f42', loomId: null, name: null, modelId: null,
  machineId: 'm-1', networkId: 'net-home', ...b,
})

it('loomKey(LM-7K3Q-92XD) is the vector the Rust beacon shares', async () => {
  expect(await loomKey('LM-7K3Q-92XD')).toBe('008e684d57595f42')
})

describe('beaconsFor', () => {
  const scan = [
    beacon({ machineId: 'm-1' }),
    beacon({ machineId: 'm-2', networkId: 'net-cafe' }),
    beacon({ machineId: 'm-3', loomKey: 'ffffffffffffffff' }),
    beacon({ machineId: 'm-4' }),
  ]
  it('keeps only the matching key and network', () => {
    expect(beaconsFor(scan, '008e684d57595f42', 'net-home').map((b) => b.machineId)).toEqual(['m-1', 'm-4'])
  })
  it('returns [] for a null network', () => {
    expect(beaconsFor(scan, '008e684d57595f42', null)).toEqual([])
  })
})

describe('publicLoomIdsSeen', () => {
  it('dedupes and skips private beacons and other networks', () => {
    const scan = [
      beacon({ machineId: 'm-1', loomId: 'LM-7K3Q-92XD' }),
      beacon({ machineId: 'm-2', loomId: 'LM-7K3Q-92XD' }),
      beacon({ machineId: 'm-3', loomKey: '92ad76ecef34d49d', loomId: 'LM-AB12-CD34' }),
      beacon({ machineId: 'm-4', loomKey: 'aaaaaaaaaaaaaaaa' }),
      beacon({ machineId: 'm-5', loomKey: 'bbbbbbbbbbbbbbbb', loomId: 'LM-ZZZZ-ZZZZ', networkId: 'net-cafe' }),
    ]
    expect(publicLoomIdsSeen(scan, 'net-home')).toEqual(['LM-7K3Q-92XD', 'LM-AB12-CD34'])
    expect(publicLoomIdsSeen(scan, null)).toEqual([])
  })
})
