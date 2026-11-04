import type { shareBars } from '../common/loomState'

/** The artboard's scale: 8 px for nothing, 140 px for the largest share. */
const barHeight = (pct: number, max: number) => Math.round(8 + (max > 0 ? (132 * pct) / max : 0))

/** One bar per machine, as `shareBars` gives them, with its percent above and its name below. */
export function Bars({ items, ariaLabel }: { items: ReturnType<typeof shareBars>; ariaLabel: string }) {
  const max = Math.max(0, ...items.map((item) => item.pct))
  return (
    <div className="bars" role="img" aria-label={ariaLabel}>
      {items.map((item) => (
        <div key={item.key} className={item.on ? 'bar1 on' : 'bar1'}>
          <b>{item.pct}</b>
          <i style={{ height: `${barHeight(item.pct, max)}px` }} />
          <span title={item.label}>{item.label}</span>
        </div>
      ))}
    </div>
  )
}
