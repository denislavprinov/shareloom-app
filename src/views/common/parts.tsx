// Small pieces of markup shared by the views: the mockup's helpers of the same purpose, same classes.
import { Icon } from '../../components/Icon'
import { isSplit } from '../../data/layout'
import type { LoomDoc } from '../../data/types'

type NetLoom = Pick<LoomDoc, 'network' | 'layout'>

/** A loom's network as the chip (short) or the tag (long) says it; a split internet loom says so in both. */
// oxlint-disable-next-line react/only-export-components
export function netLabel(loom: NetLoom, long: boolean): string {
  if (loom.network === 'lan') return long ? 'Local network' : 'Local'
  return isSplit(loom) ? 'Internet · Split' : 'Internet'
}

export function VisTag({ visibility }: { visibility: LoomDoc['visibility'] }) {
  return visibility === 'private'
    ? <span className="tag"><Icon name="lock" size={13} />Private</span>
    : <span className="tag"><Icon name="globe" size={13} />Public</span>
}
