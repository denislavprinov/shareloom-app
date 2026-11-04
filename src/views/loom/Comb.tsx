import type { combBars } from '../common/loomState'

/** One bar per layer, as `combBars` draws them. `title` is the line beside the layer count. */
export function Comb({ bars, title, ariaLabel }: { bars: ReturnType<typeof combBars>; title: string; ariaLabel: string }) {
  return (
    <div className="comb-card gl">
      <div className="row row--between">
        <span style={{ fontWeight: 600 }}>{bars.length} layers</span>
        <span className="hint">{title}</span>
      </div>
      <div className="comb" role="img" aria-label={ariaLabel}>
        {bars.map((bar, layer) => (
          <i key={layer} className={[bar.on && 'on', bar.first && 'b'].filter(Boolean).join(' ') || undefined} style={{ height: `${bar.height}%` }} />
        ))}
      </div>
    </div>
  )
}
