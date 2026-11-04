export interface DialProps {
  label: string
  value: string
  unit?: string
  state: 'neutral' | 'pass' | 'fail' | 'test' | 'wait'
}

/** One row of the check at a glance, on the hero. Sits in the `ul.dials`. */
export function Dial({ label, value, unit, state }: DialProps) {
  return (
    <li className="dialw">
      <span className={state === 'neutral' ? 'dial' : `dial dial--${state}`}>
        <b>{value}</b>
        {unit && <small>{unit}</small>}
      </span>
      {label}
    </li>
  )
}
