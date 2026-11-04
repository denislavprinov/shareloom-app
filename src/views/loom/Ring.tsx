const TONE = { volt: 'ring__fg', cyan: 'ring__fg ring__fg--cyan', lime: 'ring__fg ring__fg--lime' }
/** The arc is three quarters of the circle, on a `pathLength` of 100. */
const ARC = 75

/** A hero gauge: a percentage on an open arc, its label under it. */
export function Ring({ label, pct, tone }: { label: string; pct: number; tone: keyof typeof TONE }) {
  return (
    <div className="ring gl">
      <div className="ring__box">
        <svg className="ring__svg" viewBox="0 0 76 76" aria-hidden="true">
          <circle className="ring__bg" cx="38" cy="38" r="32" pathLength="100" style={{ strokeDasharray: `${ARC} 100` }} />
          <circle className={TONE[tone]} cx="38" cy="38" r="32" pathLength="100" style={{ strokeDasharray: `${((pct * ARC) / 100).toFixed(1)} 100` }} />
        </svg>
        <span className="ring__v">{pct}%</span>
      </div>
      <span className="ring__l">{label}</span>
    </div>
  )
}
