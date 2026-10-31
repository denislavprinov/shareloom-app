import { expect, it } from 'vitest'
import { apple36, cpu16, nvidia } from './fixtures'
import { ago, clip, deviceLabel, gbText, maskKey, whenLabel } from './format'

const MIN = 60_000
const HOUR = 60 * MIN

it('gbText', () => { expect(gbText(27)).toBe('27'); expect(gbText(19.2)).toBe('19.2'); expect(gbText(0.30000000000000004)).toBe('0.3') })

it('ago', () => {
  const now = new Date(2026, 9, 31, 12, 0)
  const before = (ms: number) => new Date(now.getTime() - ms)
  expect(ago(before(30_000), now)).toBe('just now')
  expect(ago(before(12 * MIN), now)).toBe('12 min ago')
  expect(ago(before(2 * HOUR), now)).toBe('2 h ago')
  expect(ago(before(26 * HOUR), now)).toBe('yesterday')
  expect(ago(before(3 * 24 * HOUR), now)).toBe('3 days ago')
})

it('whenLabel', () => {
  const now = new Date(2026, 9, 31, 20, 0)
  expect(whenLabel(new Date(2026, 9, 31, 9, 12), now)).toBe('Today, 09:12')
  expect(whenLabel(new Date(2026, 9, 30, 18, 40), now)).toBe('Yesterday, 18:40')
  expect(whenLabel(new Date(2026, 9, 12, 9, 12), now)).toBe('12 Oct, 09:12')
  // Calendar days, not 24 hours: ten minutes before midnight is yesterday.
  expect(whenLabel(new Date(2026, 9, 31, 23, 50), new Date(2026, 10, 1, 0, 10))).toBe('Yesterday, 23:50')
})

it('deviceLabel', () => {
  expect(deviceLabel(apple36)).toBe('Apple M3 Pro, 36 GB')
  expect(deviceLabel(nvidia)).toBe('NVIDIA GeForce RTX 4090')
  expect(deviceLabel(cpu16)).toBe(cpu16.cpuModel)
})

it('deviceLabel accepts a member machine without unifiedMemory', () => {
  expect(deviceLabel({ os: 'macos', cpuModel: 'Apple M3 Pro', gpuModel: 'Apple M3 Pro, 18-core GPU', ramGB: 36 })).toBe('Apple M3 Pro, 36 GB')
  expect(deviceLabel({ os: 'windows', cpuModel: 'AMD Ryzen 9 7950X', gpuModel: 'NVIDIA GeForce RTX 4090', ramGB: 64 })).toBe('NVIDIA GeForce RTX 4090')
})

it('maskKey', () => expect(maskKey('sl_live_4Qm9Tz2Vx8Kc1Rw7Hn3f')).toBe('sl_live_••••••••••••n3f'))

it('clip keeps whole code points within the limit', () => {
  expect(clip('  ab  ', 80)).toBe('ab')
  expect(clip('a'.repeat(79) + '😀', 80)).toBe('a'.repeat(79))
  expect(clip('a'.repeat(78) + '😀', 80)).toBe('a'.repeat(78) + '😀')
  expect(clip('x'.repeat(90), 80)).toHaveLength(80)
})
