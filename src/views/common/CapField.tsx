// The participant cap, shared by Create and Settings.
import { Ruler } from '../../components/Ruler'
import { Hint } from './Hint'

// oxlint-disable-next-line react/only-export-components
export const clampInt = (v: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, Math.round(Number.isFinite(v) ? v : lo)))

const MAX_CAP = 64

/** The participant cap: a ruler, `min..64` (min is at least 2), whole numbers. */
export function CapField({ value, min, onChange }: { idPrefix: string; value: number; min: number; onChange: (n: number) => void }) {
  const lo = Math.max(2, min)
  const cap = clampInt(value, lo, MAX_CAP)
  return (
    <Ruler
      label="Participant cap" value={cap} min={lo} max={MAX_CAP} step={1} valueText={`${cap} people`}
      // Under the ruler: in the label its "?" and tooltip would join the slider's accessible name.
      hint={min > 2 ? <Hint about="the cap">Can’t go below the {min} current members.</Hint> : undefined}
      onChange={onChange}
    />
  )
}
