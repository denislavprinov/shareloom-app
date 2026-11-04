interface DotProgressProps {
  value: number
  max: number
  dots: number
  /** For a white card: the dark default sits on the hero and the deck. */
  light?: boolean
}

/** A progress bar of dots. Decorative: the words beside it say the number. */
export function DotProgress({ value, max, dots, light }: DotProgressProps) {
  const on = max > 0 ? Math.round(Math.min(1, Math.max(0, value / max)) * dots) : 0
  return (
    <span className={light ? 'dprog dprog--light' : 'dprog'} aria-hidden="true">
      {Array.from({ length: dots }, (_, i) => <i key={i} className={i < on ? 'on' : undefined} />)}
    </span>
  )
}
