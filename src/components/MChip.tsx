import type { CatalogueModel } from '../catalogue/catalogue'
import { threadOf } from './art'

/** A model's name in its thread. A model the catalogue doesn't have takes the colours of its ground. */
export function MChip({ model, dark }: { model: Pick<CatalogueModel, 'id' | 'name'>; dark?: boolean }) {
  const thread = threadOf(model.id)
  const classes = ['mchip', dark && 'mchip--dark', thread !== null && `t${thread}`].filter(Boolean).join(' ')
  return <span className={classes}><i />{model.name}</span>
}
