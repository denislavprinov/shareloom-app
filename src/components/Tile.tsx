import type { ReactNode } from 'react'
import { Hint } from '../views/common/Hint'
import { Icon, type IconName } from './Icon'

interface TileProps {
  label: string
  sub?: string
  /** The "?" hint's text, beside the label. */
  q?: string
  icon?: IconName
  tone?: 'peach' | 'peri' | 'lilac' | 'mint' | 'lemon'
  children: ReactNode
}

/** A stat tile: a two-line label over an icon and a number. */
export function Tile({ label, sub, q, icon, tone = 'peach', children }: TileProps) {
  // The space outside the spans keeps the accessible name apart ("Requests today"); `.two` is a flex column, so it doesn't render.
  const heading = <h3 className="two"><span>{label}</span>{sub && <>{' '}<span>{sub}</span></>}</h3>
  return (
    <article className="tile">
      {q ? (
        <div className="row row--between" style={{ alignItems: 'flex-start' }}>
          {heading}
          <Hint about={label}>{q}</Hint>
        </div>
      ) : heading}
      <div className="tile__foot">
        {icon && <span className={`itile itile--${tone}`} aria-hidden="true"><Icon name={icon} size={24} bold /></span>}
        {children}
      </div>
    </article>
  )
}
