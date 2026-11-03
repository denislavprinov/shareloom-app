import { useId, type KeyboardEvent, type ReactNode } from 'react'

interface RulerProps {
  label: ReactNode
  value: number
  min: number
  max: number
  step: number
  /** What the value means in words: the output beside the label and the input's `aria-valuetext`. */
  valueText: string
  /** A mark in value units; hidden outside min..max. */
  tick?: number
  dark?: boolean
  disabled?: boolean
  hint?: ReactNode
  onChange?: (value: number) => void
}

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max)

const STEP_BY_KEY: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }

/** A range input drawn as a tick ruler with one marker. */
export function Ruler({ label, value, min, max, step, valueText, tick, dark, disabled, hint, onChange }: RulerProps) {
  const id = useId()
  // One stop (a limit of exactly 1 GB) has no width to divide. A value out of range sits where the input clamps it.
  const position = (v: number) => `${max === min ? 0 : ((clamp(v, min, max) - min) / (max - min)) * 100}%`
  const fill = position(value)

  // user-event and jsdom don't step a range, and a browser's own step would land on top of this one.
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const direction = STEP_BY_KEY[e.key]
    if (direction === undefined) return
    e.preventDefault()
    onChange?.(clamp(value + direction * step, min, max))
  }

  return (
    <div className="field">
      <div className="rulerf__top">
        <label className="label" htmlFor={id}>{label}</label>
        <output className="rulerf__v" htmlFor={id}>{valueText}</output>
      </div>
      <div className={dark ? 'ruler ruler--dark' : 'ruler'}>
        <span className="ruler__fill" style={{ width: fill }} />
        {tick !== undefined && tick >= min && tick <= max && (
          <span
            aria-hidden="true"
            style={{ position: 'absolute', top: 2, bottom: 2, left: position(tick), width: 2, borderRadius: 1, background: 'var(--rose-ink)' }}
          />
        )}
        <span className="ruler__mark" style={{ left: fill }} />
        <input
          type="range"
          id={id}
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          aria-valuetext={valueText}
          onChange={(e) => onChange?.(Number(e.target.value))}
          onKeyDown={onKeyDown}
        />
      </div>
      {hint != null && <p className="hint">{hint}</p>}
    </div>
  )
}
