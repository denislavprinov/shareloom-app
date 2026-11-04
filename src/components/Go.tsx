import type { ReactNode } from 'react'
import { Icon } from './Icon'

interface GoProps {
  big?: boolean
  href?: string
  onClick?: () => void
  children: ReactNode
}

/** The chevron call to action, for the one step a screen is about: a link with `href`, else a button. */
export function Go({ big, href, onClick, children }: GoProps) {
  const className = big ? 'go go--big' : 'go'
  const content = <><Icon name="chevron" size={big ? 34 : 22} bold />{children}</>
  if (href !== undefined) return <a className={className} href={href} onClick={onClick}>{content}</a>
  return <button type="button" className={className} onClick={onClick}>{content}</button>
}
