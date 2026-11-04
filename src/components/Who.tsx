import type { ReactNode } from 'react'
import { initialsOf } from '../auth/displayName'

/** `.av--1` to `.av--6`, the same for a name every time. `.av--0`, the ink one, is you. */
// oxlint-disable-next-line react/only-export-components
export function avatarTone(name: string): number {
  let hash = 0
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0
  return (hash % 6) + 1
}

interface WhoProps {
  name: string
  you?: boolean
  owner?: boolean
  sub?: ReactNode
}

/** A person: avatar, name, the You and Owner tags, and a line under the name. */
export function Who({ name, you, owner, sub }: WhoProps) {
  return (
    <span className="who">
      <span className={`av av--${you ? 0 : avatarTone(name)}`} aria-hidden="true">{initialsOf(name)}</span>
      <span className="who__t">
        {/* The spaces keep a table row's name apart ("Mira Lindqvist You Owner"); `.who__n` is flex, so they don't render. */}
        <span className="who__n">
          {name}
          {you && <>{' '}<span className="you">You</span></>}
          {owner && <>{' '}<span className="tag tag--owner">Owner</span></>}
        </span>
        {sub && <span className="who__s">{sub}</span>}
      </span>
    </span>
  )
}
