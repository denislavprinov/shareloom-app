const DOTS = [
  [7.5, 2.5], [17.5, 2.5],
  [2.5, 7.5], [7.5, 7.5], [12.5, 7.5], [17.5, 7.5], [22.5, 7.5],
  [7.5, 12.5], [17.5, 12.5],
  [2.5, 17.5], [7.5, 17.5], [12.5, 17.5], [17.5, 17.5], [22.5, 17.5],
  [7.5, 22.5], [17.5, 22.5],
]

/**
 * The mark and the "Shareloom" wordmark. The mark's size and fill are attributes, and the row is inline, so it lays
 * out with no rule of its own.
 */
export function Logo() {
  return (
    <span className="logo" style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
      <svg className="mark" width="22" height="22" viewBox="0 0 25 25" fill="currentColor" aria-hidden="true">
        {DOTS.map(([cx, cy]) => <circle key={`${cx},${cy}`} cx={cx} cy={cy} r={2.1} />)}
      </svg>
      <span className="wordmark">Shareloom</span>
    </span>
  )
}
