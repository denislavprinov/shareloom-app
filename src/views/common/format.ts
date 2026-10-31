// Text for numbers, dates, devices and keys, as the mockup writes them.
import type { MachineSnapshot } from '../../data/types'

export { gbText, orList, osName } from '../../checks/evaluate'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 4080 → '4,080'. */
export const fmt = (n: number): string => Math.round(n).toLocaleString('en-US')

/** 'just now', '12 min ago', '2 h ago', 'yesterday', '3 days ago'. */
export function ago(d: Date, now: Date = new Date()): string {
  const ms = now.getTime() - d.getTime()
  if (ms < MIN) return 'just now'
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`
  if (ms < 2 * DAY) return 'yesterday'
  return `${Math.floor(ms / DAY)} days ago`
}

const pad = (n: number) => String(n).padStart(2, '0')
const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** 'Today, 09:12', 'Yesterday, 18:40', '12 Oct, 09:12' (local calendar days). */
export function whenLabel(d: Date, now: Date = new Date()): string {
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const today = dayStart(now)
  const day = dayStart(d)
  if (day === today) return `Today, ${time}`
  if (day === dayStart(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return `Yesterday, ${time}`
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${time}`
}

/**
 * How other members see a machine. Only Apple Silicon Macs are probed as unified, so a member's
 * machine (no `unifiedMemory`) counts as unified on macOS: 'Apple M3 Pro, 36 GB'. Else the GPU, else the CPU.
 */
export function deviceLabel(m: Pick<MachineSnapshot, 'os' | 'cpuModel' | 'gpuModel' | 'ramGB'> & { unifiedMemory?: boolean }): string {
  if (m.unifiedMemory ?? m.os === 'macos') return `${m.cpuModel}, ${m.ramGB} GB`
  return m.gpuModel ?? m.cpuModel
}

export const firstName = (s: string): string => s.trim().split(/\s+/)[0] ?? ''

/** First 8 characters, 12 dots, last 3. */
export const maskKey = (k: string): string => `${k.slice(0, 8)}${'•'.repeat(12)}${k.slice(-3)}`

/** Trimmed, then whole code points while the UTF-16 length stays within `max` (the rules' `size()` limit). */
export function clip(s: string, max: number): string {
  let out = ''
  for (const ch of s.trim()) {
    if (out.length + ch.length > max) break
    out += ch
  }
  return out
}
