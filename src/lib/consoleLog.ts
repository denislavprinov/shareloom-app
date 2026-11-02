// The webview's warnings and errors in the app log file too: a built app has no devtools, and a restart loses the
// console. Firebase's own logger looks the console up on each call, so its warnings go there as well.
import { logToFile } from '../ipc/commands'

/** One record's most characters: a large object must not fill the 4 MiB log file, which starts over when full. */
export const LOG_MAX_CHARS = 2000

type Level = 'warn' | 'error'

const describe = (v: unknown): string => {
  if (typeof v === 'string') return v
  if (v instanceof Error) {
    const code = (v as { code?: unknown }).code
    const text = `${v.name}: ${v.message}`
    return typeof code === 'string' && !v.message.includes(code) ? `${text} (${code})` : text
  }
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)   // circular, or a BigInt
  }
}

const format = (args: unknown[]): string => {
  const text = args.map(describe).join(' ')
  return text.length > LOG_MAX_CHARS ? `${text.slice(0, LOG_MAX_CHARS - 1)}…` : text
}

/**
 * Makes `target.warn` and `target.error` also send each record to the log file. A refused send is dropped
 * silently: logging it would send again.
 */
export function forwardConsole(
  send: (level: Level, message: string) => Promise<unknown> = logToFile,
  target: Pick<Console, Level> = console,
): void {
  for (const level of ['warn', 'error'] as const) {
    const original = target[level].bind(target)
    target[level] = (...args: unknown[]) => {
      original(...args)
      send(level, format(args)).catch(() => {})
    }
  }
}
