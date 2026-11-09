import { expect, it } from 'vitest'
import { usableModelMemoryGB } from '../checks/memory'
import { catalogue, modelById, validateCatalogue, type CatalogueModel } from './catalogue'

const valid: CatalogueModel = {
  id: 'test-model', name: 'Test model', family: 'test', ggufUrl: 'https://example.invalid/test-model.gguf',
  sha256: 'a'.repeat(64), sizeGB: 5.4, layers: 36, memoryGB: 9, license: 'test',
}

it('the shipped catalogue is valid', () => expect(validateCatalogue(catalogue)).toEqual([]))
it.each([
  [{ sha256: 'abc' }, 'sha256'], [{ ggufUrl: 'http://x/y.gguf' }, 'ggufUrl'], [{ memoryGB: 1, sizeGB: 2 }, 'memoryGB'],
  [{ layers: 0 }, 'layers'], [{ id: 'Bad Id' }, 'id'],
])('flags %j', (patch, field) => expect(validateCatalogue([{ ...valid, ...patch }]).join()).toContain(field))
it('flags duplicate ids', () => expect(validateCatalogue([valid, valid])).not.toEqual([]))
it('flags anything that is not an array of objects', () => {
  expect(validateCatalogue({ models: [valid] })).not.toEqual([])
  expect(validateCatalogue([valid, null])).not.toEqual([])
})
it('has a model that fits a 16 GB Mac', () =>
  expect(catalogue.some((m) => m.memoryGB <= usableModelMemoryGB({ unifiedMemory: true, ramGB: 16, vramGB: 12 }))).toBe(true))
it('modelById finds entries', () => expect(modelById(catalogue[0].id)).toBe(catalogue[0]))
it('has 4 to 6 models and no placeholders', () => { expect(catalogue.length).toBeGreaterThanOrEqual(4); expect(catalogue.length).toBeLessThanOrEqual(6); expect(catalogue.some((m) => m.family === 'placeholder')).toBe(false); });
it('pins every URL to a commit on huggingface', () => { for (const m of catalogue) expect(m.ggufUrl).toMatch(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\/[^/]+\.gguf$/); });
it('has a permissive license', () => { for (const m of catalogue) expect(['Apache-2.0', 'MIT']).toContain(m.license); });
it('keeps qwen3-8b-q4km exact', () => { expect(modelById('qwen3-8b-q4km')).toMatchObject({ layers: 36, sizeGB: 5.0, memoryGB: 7.3, sha256: 'd98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785' }); });
it.each([['a string', 'none'], ['an array', ['none']], ['null', null]])('flags a thinkingOff that is %s', (_, bad) =>
  expect(validateCatalogue([{ ...valid, thinkingOff: bad }]).join()).toContain('thinkingOff'))
it('says how each thinking model stops thinking', () => {
  for (const id of ['qwen3-8b-q4km', 'qwen3-32b-q8', 'qwen3.8-27b-q4km']) {
    expect(modelById(id)?.thinkingOff).toEqual({ chat_template_kwargs: { enable_thinking: false } })
  }
  expect(modelById('gpt-oss-20b-mxfp4')?.thinkingOff).toEqual({ reasoning_effort: 'low' })
  expect(modelById('ministral-3-14b-q4km')?.thinkingOff).toBeUndefined()
  expect(modelById('mistral-small-3.2-24b-q8')?.thinkingOff).toBeUndefined()
})
