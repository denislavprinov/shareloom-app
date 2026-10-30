import { Timestamp } from 'firebase/firestore'
import { expect, it } from 'vitest'
import { canRequestAgainAt, REREQUEST_AFTER_MS } from './requests'
import type { JoinRequestDoc, MachineSnapshot } from './types'

const request = (o: Partial<JoinRequestDoc> = {}): JoinRequestDoc => ({
  uid: 'carol', ownerUid: 'alice', status: 'pending', displayName: 'Carol', nodeId: 'c'.repeat(64),
  machine: { machineId: 'm-carol' } as MachineSnapshot, checks: {}, allPass: true,
  createdAt: Timestamp.fromMillis(Date.UTC(2026, 9, 29, 12)), decidedAt: null, ...o,
})

it('canRequestAgainAt is decidedAt + 24 h for a declined request', () => {
  expect(REREQUEST_AFTER_MS).toBe(86_400_000)
  const decidedAt = Timestamp.fromMillis(Date.UTC(2026, 9, 30, 12, 30))
  expect(canRequestAgainAt(request({ status: 'declined', decidedAt }))).toEqual(new Date(Date.UTC(2026, 9, 31, 12, 30)))
})

it('canRequestAgainAt is null for none and withdrawn', () => {
  expect(canRequestAgainAt(null)).toBeNull()
  expect(canRequestAgainAt(request({ status: 'withdrawn' }))).toBeNull()
})
