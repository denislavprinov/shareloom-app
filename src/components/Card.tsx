import type { ReactNode } from 'react'
import { Hint } from '../views/common/Hint'

interface CardProps {
  title?: string
  hint?: ReactNode
  /** The "?" hint's text, beside the title. */
  q?: string
  night?: boolean
  thread?: number
  actions?: ReactNode
  className?: string
  children: ReactNode
}

/** A white card (dark with `night`), with a head when it has anything to put there. */
export function Card({ title, hint, q, night, thread, actions, className, children }: CardProps) {
  const classes = ['card', night && 'card--night', thread !== undefined && `t${thread}`, className].filter(Boolean).join(' ')
  return (
    <section className={classes}>
      {(title || q || hint || actions) && (
        <div className="chead">
          <div className="chead__t">
            {title && <h2 className="h">{title}</h2>}
            {q && <Hint about={title ?? 'this'}>{q}</Hint>}
          </div>
          {(hint || actions) && (
            <div className="row">
              {hint && <span className="hint">{hint}</span>}
              {actions}
            </div>
          )}
        </div>
      )}
      {children}
    </section>
  )
}
