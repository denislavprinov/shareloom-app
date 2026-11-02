// The Use tab's Thinking switch: one on or off per loom, kept on this machine. It holds no chat text.
import type { LoomDoc } from '../../data/types'

/** Off on a split internet loom, where every thinking token pays the split's per-token cost; on elsewhere. */
export const defaultThinking = (loom: Pick<LoomDoc, 'network' | 'layout'>): boolean =>
  !(loom.network === 'internet' && loom.layout === 'split')

export const thinkingKey = (loomId: string): string => `shareloom.thinking.${loomId}`

/** The stored choice; `fallback` when there is none, it isn't `on` or `off`, or the storage can't be read. */
export function readThinking(loomId: string, fallback: boolean): boolean {
  try {
    const stored = localStorage.getItem(thinkingKey(loomId))
    if (stored === 'on') return true
    if (stored === 'off') return false
  } catch {
    // No usable storage: the fallback.
  }
  return fallback
}

/** Keeps the choice; a storage that refuses only means the loom's default returns next time. */
export function writeThinking(loomId: string, on: boolean): void {
  try {
    localStorage.setItem(thinkingKey(loomId), on ? 'on' : 'off')
  } catch {
    // Nothing to do: the switch still holds for this visit.
  }
}
