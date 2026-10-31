import { expect, it } from 'vitest'
import { Timestamp } from 'firebase/firestore'
import type { ModelConfig, RuntimeStatus } from '../data/types'
import { presenceFromStatus } from './presenceFromStatus'

type LoomStatus = RuntimeStatus['looms'][number]

const config: ModelConfig = { memoryGB: 20, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: Timestamp.fromMillis(0) }

const status = (over: Partial<LoomStatus> = {}): LoomStatus => ({
  loomId: 'LM-T4GN-8RVA', state: 'serving', load: 0.4, layers: null, isHead: false, error: null,
  usage: { day: '2026-10-31', requestsServed: 3, tokensServed: 120, requestsMade: 1 },
  ...over,
})

it('maps error state to idle', () => {
  expect(presenceFromStatus(status({ state: 'error', error: 'Engine crashed' }), 'internet', config, null).state).toBe('idle')
  for (const state of ['serving', 'loading', 'downloading', 'paused', 'idle'] as const) {
    expect(presenceFromStatus(status({ state }), 'internet', config, null).state).toBe(state)
  }
})

it('nodeAddr only for internet looms', () => {
  expect(presenceFromStatus(status(), 'internet', config, 'addr-me').nodeAddr).toBe('addr-me')
  expect(presenceFromStatus(status(), 'lan', config, 'addr-me').nodeAddr).toBeNull()
  expect(presenceFromStatus(status(), 'internet', config, null).nodeAddr).toBeNull()
})

it('givenMemoryGB from config', () => {
  expect(presenceFromStatus(status(), 'lan', { ...config, memoryGB: 12.5 }, null)).toEqual({
    state: 'serving', load: 0.4, givenMemoryGB: 12.5, layers: null, nodeAddr: null,
  })
})

it('layers pass through', () => {
  expect(presenceFromStatus(status({ layers: [0, 20] }), 'lan', config, null).layers).toEqual([0, 20])
  expect(presenceFromStatus(status({ layers: null }), 'lan', config, null).layers).toBeNull()
})
