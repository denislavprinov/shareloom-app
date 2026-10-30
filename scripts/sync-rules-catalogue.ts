import { readFileSync, writeFileSync } from 'node:fs'
import models from '../src/catalogue/models.json' with { type: 'json' }
import type { CatalogueModel } from '../src/catalogue/catalogue.ts'

const BEGIN = '// BEGIN CATALOGUE'
const END = '// END CATALOGUE'

/** The generated function line, e.g. `function catalogueMemoryGB() { return {'a': 9, 'b': 30}; }`. */
export function renderCatalogueBlock(list: readonly Pick<CatalogueModel, 'id' | 'memoryGB'>[]): string {
  return `    function catalogueMemoryGB() { return {${list.map((m) => `'${m.id}': ${m.memoryGB}`).join(', ')}}; }`
}

/** The line(s) between the BEGIN line and the END marker. */
export function extractCatalogueBlock(rules: string): string {
  const start = rules.indexOf('\n', rules.indexOf(BEGIN)) + 1
  const end = rules.lastIndexOf('\n', rules.indexOf(END))
  if (rules.indexOf(BEGIN) < 0 || rules.indexOf(END) < 0 || end < start) throw new Error('catalogue markers missing in firestore.rules')
  return rules.slice(start, end)
}

if (import.meta.main) {
  const file = new URL('../firebase/firestore.rules', import.meta.url)
  const rules = readFileSync(file, 'utf8')
  const block = renderCatalogueBlock(models as CatalogueModel[])
  const current = extractCatalogueBlock(rules)
  if (current === block) console.log('firestore.rules catalogue is up to date')
  else {
    writeFileSync(file, rules.replace(current, block))
    console.log('firestore.rules catalogue updated')
  }
}
