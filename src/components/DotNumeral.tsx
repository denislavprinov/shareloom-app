interface DotNumeralProps {
  value: string | number
  of?: string | number
  unit?: string
  size?: 'xl' | 'l' | 'm' | 's'
}

/** A number in dots, 24 px and up; what follows it (`/38 GB`, ` cores`, `%`) steps down. */
export function DotNumeral({ value, of, unit, size }: DotNumeralProps) {
  const rest = `${of === undefined ? '' : `/${of}`}${unit === undefined ? '' : unit === '%' ? '%' : ` ${unit}`}`
  return (
    <span className={size ? `dn dn--${size}` : 'dn'}>
      {value}
      {rest && <small>{rest}</small>}
    </span>
  )
}
