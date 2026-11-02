import models from './models.json' with { type: 'json' }

export type CatalogueModel = {
  id: string
  name: string
  family: string
  ggufUrl: string
  sha256: string
  sizeGB: number
  layers: number
  memoryGB: number
  license: string
  // The request fields that turn thinking off; absent when the model never thinks.
  thinkingOff?: Record<string, unknown>
}

export const catalogue = models as CatalogueModel[]

export function modelById(id: string): CatalogueModel | undefined {
  return catalogue.find((m) => m.id === id)
}

const ID_RE = /^[a-z0-9][a-z0-9.-]{1,63}$/
const SHA256_RE = /^[0-9a-f]{64}$/

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const isText = (x: unknown): x is string => typeof x === 'string' && x.trim() !== ''

// The problems, one line each; empty when valid. Plan 3's real entries must pass it.
export function validateCatalogue(models: unknown): string[] {
  if (!Array.isArray(models)) return ['the catalogue must be an array']
  const problems: string[] = []
  const seen = new Set<string>()
  models.forEach((entry: unknown, i) => {
    if (typeof entry !== 'object' || entry === null) {
      problems.push(`model ${i}: must be an object`)
      return
    }
    const { id, name, family, ggufUrl, sha256, sizeGB, layers, memoryGB, license, thinkingOff } = entry as Record<string, unknown>
    const at = `model ${i}`
    if (typeof id !== 'string' || !ID_RE.test(id)) problems.push(`${at}: id must match ${ID_RE}`)
    else if (seen.has(id)) problems.push(`${at}: id ${id} is a duplicate`)
    else seen.add(id)
    if (typeof ggufUrl !== 'string' || !ggufUrl.startsWith('https://')) problems.push(`${at}: ggufUrl must start with https://`)
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) problems.push(`${at}: sha256 must be 64 lowercase hex characters`)
    if (!isNumber(sizeGB) || sizeGB <= 0) problems.push(`${at}: sizeGB must be above 0`)
    if (!isNumber(memoryGB) || (isNumber(sizeGB) && memoryGB < sizeGB)) problems.push(`${at}: memoryGB must be at least sizeGB`)
    if (!isNumber(layers) || !Number.isInteger(layers) || layers < 1) problems.push(`${at}: layers must be a positive integer`)
    if (!isText(name)) problems.push(`${at}: name must not be empty`)
    if (!isText(family)) problems.push(`${at}: family must not be empty`)
    if (!isText(license)) problems.push(`${at}: license must not be empty`)
    if (thinkingOff !== undefined && (typeof thinkingOff !== 'object' || thinkingOff === null || Array.isArray(thinkingOff))) {
      problems.push(`${at}: thinkingOff must be an object`)
    }
  })
  return problems
}
