import { gbText } from '../checks/text'
import { tenths } from '../checks/memory'

interface SegsItem {
  key: string
  label: string
  /** `null`: nobody knows the amount, so the item keeps its name and takes the narrowest width. */
  gb: number | null
  kind: 'you' | 'peer' | 'free'
  dim?: boolean
  /** Thread colour, class `tN` on the item: `.segs__bar` is `var(--t)`. */
  thread?: number
}

interface SegsProps {
  items: SegsItem[]
  ariaLabel: string
}

/** The memory bar: one segment per item, sized by its GB. */
export function Segs({ items, ariaLabel }: SegsProps) {
  return (
    <div className="segs" role="img" aria-label={ariaLabel}>
      {items.filter((item) => item.gb === null || tenths(item.gb) > 0).map((item) => (
        <div
          key={item.key}
          className={['segs__i', item.kind === 'free' && 'segs__i--free', item.thread !== undefined && `t${item.thread}`].filter(Boolean).join(' ')}
          style={{ flex: item.gb === null ? '0 0 56px' : `${item.gb} 1 0` }}
        >
          <span className="segs__bar" style={item.dim ? { opacity: 0.5 } : undefined} />
          <span className="segs__cap"><b>{item.label}</b>{item.gb !== null && `${gbText(item.gb)} GB`}</span>
        </div>
      ))}
    </div>
  )
}
