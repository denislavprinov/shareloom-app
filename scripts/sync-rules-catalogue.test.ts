import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { catalogue, type CatalogueModel } from '../src/catalogue/catalogue.ts'
import { extractCatalogueBlock, renderCatalogueBlock } from './sync-rules-catalogue.ts'

it('renders the block from models.json', () =>
  expect(renderCatalogueBlock([{ id: 'a', memoryGB: 9 }, { id: 'b', memoryGB: 30 }] as CatalogueModel[]))
    .toContain("function catalogueMemoryGB() { return {'a': 9, 'b': 30}; }"))
it('firestore.rules is in sync with models.json', () =>
  expect(extractCatalogueBlock(readFileSync('firebase/firestore.rules', 'utf8'))).toBe(renderCatalogueBlock(catalogue)))
it('extractCatalogueBlock throws without the markers', () => {
  expect(() => extractCatalogueBlock('rules_version = \'2\';\n')).toThrow('catalogue markers missing')
  expect(() => extractCatalogueBlock('// BEGIN CATALOGUE\n// END CATALOGUE\n')).toThrow('catalogue markers missing')
})
