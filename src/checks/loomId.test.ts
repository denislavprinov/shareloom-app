import { expect, it } from 'vitest'
import { generateLoomId, LOOM_ID_RE, loomKey, normaliseLoomId } from './loomId'

it('generates IDs that match the spec regex', () => {
  for (let i = 0; i < 1000; i++) expect(generateLoomId()).toMatch(LOOM_ID_RE)
})
it('maps bytes to Crockford characters', () => {
  expect(generateLoomId(() => new Uint8Array([0, 1, 31, 32, 10, 18, 255, 17]))).toBe('LM-01Z0-AJZH')
})
it.each([
  ['lm-ab12-cd34', 'LM-AB12-CD34'], ['AB12CD34', 'LM-AB12-CD34'], [' LM AB12 CD34\n', 'LM-AB12-CD34'],
  ['lmab12-cd34', 'LM-AB12-CD34'], ['LM-AB1O-CD34', 'LM-AB10-CD34'], ['LM-ABIL-CD34', 'LM-AB11-CD34'],
  ['LM_AB12_CD34', 'LM-AB12-CD34'],
])('normalises %j', (input, out) => expect(normaliseLoomId(input)).toBe(out))
it.each(['', 'hello', 'LM-AB12-CD3', 'LM-AB12-CD345', 'LM-AB12-CD3U', 'XX-AB12-CD34', 'LM-AB12-CD3!'])(
  'rejects %j', (input) => expect(normaliseLoomId(input)).toBeNull())
it('loomKey is 16 hex chars of sha256', async () => expect(await loomKey('LM-AB12-CD34')).toMatch(/^[0-9a-f]{16}$/))
it('loomKey is the first 16 hex chars of sha256(loomId)', async () => {
  expect(await loomKey('LM-AB12-CD34')).toBe('92ad76ecef34d49d')
})
