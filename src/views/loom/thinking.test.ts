import { beforeEach, expect, it, vi } from 'vitest'
import { defaultThinking, readThinking, thinkingKey, writeThinking } from './thinking'

beforeEach(() => localStorage.clear())

it('defaults off on a split internet loom and on elsewhere', () => {
  expect(defaultThinking({ network: 'internet', layout: 'split' })).toBe(false)
  expect(defaultThinking({ network: 'internet', layout: 'copies' })).toBe(true)
  expect(defaultThinking({ network: 'lan', layout: 'split' })).toBe(true)
})

it('reads the fallback when nothing is stored', () => {
  expect(readThinking('LM-AAAA-0001', false)).toBe(false)
  expect(readThinking('LM-AAAA-0001', true)).toBe(true)
})

it('remembers on and off per loom', () => {
  writeThinking('LM-AAAA-0001', true)
  expect(readThinking('LM-AAAA-0001', false)).toBe(true)
  expect(readThinking('LM-AAAA-0002', false)).toBe(false)
  writeThinking('LM-AAAA-0001', false)
  expect(readThinking('LM-AAAA-0001', true)).toBe(false)
})

it('falls back on a value it does not know', () => {
  localStorage.setItem(thinkingKey('LM-AAAA-0003'), 'maybe')
  expect(readThinking('LM-AAAA-0003', true)).toBe(true)
})

it('survives a storage that throws', () => {
  const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('quota')
  })
  expect(readThinking('LM-AAAA-0004', false)).toBe(false)
  spy.mockRestore()
})

it('survives a storage that throws on a write', () => {
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota')
  })
  expect(() => writeThinking('LM-AAAA-0005', true)).not.toThrow()
  spy.mockRestore()
  expect(readThinking('LM-AAAA-0005', false)).toBe(false)
})

it('survives no storage at all', () => {
  vi.stubGlobal('localStorage', undefined)
  expect(readThinking('LM-AAAA-0006', true)).toBe(true)
  expect(() => writeThinking('LM-AAAA-0006', false)).not.toThrow()
  vi.unstubAllGlobals()
})
