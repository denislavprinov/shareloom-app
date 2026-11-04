// How amounts, operating systems and lists read in the UI. Pure.
import type { OsFamily } from '../data/types'
import { tenths } from './memory'

const OS_NAMES: Record<OsFamily, string> = { macos: 'macOS', windows: 'Windows', linux: 'Linux' }
/** Whole when whole, else one decimal: 27 → '27', 19.2 → '19.2', 0.30000000000000004 → '0.3'. */
export function gbText(x: number): string {
  const t = tenths(x)
  return Number.isInteger(t) ? String(t) : t.toFixed(1)
}
export function osName(f: OsFamily): string {
  return OS_NAMES[f]
}
/** ['macOS'] → 'macOS'; ['macOS', 'Windows'] → 'macOS or Windows'; three → 'macOS, Windows or Linux'. */
export function orList(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`
}
