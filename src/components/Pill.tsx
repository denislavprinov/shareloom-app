import type { ReactNode } from 'react'

export type PillKind = 'serving' | 'ok' | 'downloading' | 'loading' | 'waiting' | 'paused' | 'sent' | 'offline' | 'full' | 'error' | 'below' | 'member'

/** A status in its tint; the tint brings its own ink. */
export function Pill({ kind, children }: { kind: PillKind; children: ReactNode }) {
  return <span className={`pill pill--${kind}`}>{children}</span>
}
