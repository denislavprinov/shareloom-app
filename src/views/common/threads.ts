import { catalogue } from '../../catalogue/catalogue'

/** A model's thread colour: `--p0` … `--p7` by its place in the catalogue; an unknown model gets the accent. */
export function threadVar(modelId: string): string {
  const i = catalogue.findIndex((m) => m.id === modelId)
  return i < 0 ? 'var(--accent)' : `var(--p${i % 8})`
}
