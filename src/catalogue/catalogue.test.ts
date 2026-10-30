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
