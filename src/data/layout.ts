// A loom's layout: copies (each machine holds the whole model) or split (the model's layers spread over machines).
// Set at creation and never changed; a lan loom always splits, and a doc from before the field reads by its network.
import type { Layout, NetworkMode } from './types'

/** The doc's layout: always `'split'` on lan, else the stored value, `'copies'` when a legacy doc has none. */
export const layoutOf = (doc: { network: NetworkMode; layout?: Layout }): Layout =>
  doc.network === 'lan' ? 'split' : doc.layout ?? 'copies'

/** Whether the loom splits the model across machines: every lan loom, and a split internet one. */
export const isSplit = (loom: { network: NetworkMode; layout: Layout }): boolean =>
  loom.network === 'lan' || loom.layout === 'split'
