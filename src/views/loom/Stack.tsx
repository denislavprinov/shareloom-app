/** The blocks' height together when every one has room for its text, and the least that still holds that text. */
const TOTAL_PX = 237
const MIN_BLOCK_PX = 74
/** `.stack__blocks`' gap. */
const GAP_PX = 3
/** `.stack__now`'s line sits in the gap above its block. */
const NOW_ABOVE_PX = 2
const TONES = ['a', 'b', 'c']

interface StackProps {
  /** `range` is the label; `layers` sizes the block and names its place on the axis. */
  blocks: { key: string; label: string; range: string; layers: [number, number]; device: string; gb: string; you: boolean }[]
  standby: { key: string; initials: string; tone: number }[]
  ariaLabel: string
}

/** An internet split: who holds which layers, top to bottom, with this machine's place marked, and who stands by. */
export function Stack({ blocks, standby, ariaLabel }: StackProps) {
  const spans = blocks.map((b) => b.layers[1] - b.layers[0] + 1)
  const total = spans.reduce((sum, n) => sum + n, 0)
  const heights = spans.map((n) => Math.max(MIN_BLOCK_PX, Math.round((n * TOTAL_PX) / total)))
  const mine = blocks.findIndex((b) => b.you)
  const above = heights.slice(0, Math.max(0, mine)).reduce((sum, h) => sum + h + GAP_PX, 0)

  return (
    <>
      <div className="stack" role="img" aria-label={ariaLabel}>
        <div className="stack__axis">
          {blocks.map((b, i) => (
            <span key={b.key} style={i < blocks.length - 1 ? { height: heights[i] + GAP_PX } : undefined}>{b.layers[0]}</span>
          ))}
        </div>
        <div className="stack__blocks">
          {blocks.map((b, i) => (
            <div key={b.key} className={`sblk sblk--${TONES[i % TONES.length]}`} style={{ height: heights[i] }}>
              <div className="sblk__top"><span>{b.label}</span><span className="num">{b.range}</span></div>
              <div className="sblk__rule" />
              <div className="sblk__sub"><span>{b.device}</span><span className="num">{b.gb}</span></div>
            </div>
          ))}
        </div>
        {mine >= 0 && (
          <div className="stack__now" style={{ top: Math.max(0, above - NOW_ABOVE_PX) }}><span className="stack__nowl">You</span></div>
        )}
      </div>
      {standby.length > 0 && (
        <div className="row" style={{ marginTop: 14 }}>
          <span className="hint">Standing by</span>
          {standby.map((s) => <span key={s.key} className={`av av--${s.tone}`} aria-hidden="true">{s.initials}</span>)}
        </div>
      )}
    </>
  )
}
