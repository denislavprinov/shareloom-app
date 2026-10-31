// Copies the core's per-day usage counters into `looms/{loomId}/usage/{day}_{uid}`: at each UTC hour and at
// 23:59:30 UTC, only what changed since the last successful write, and never one doc twice within an hour except
// the final write of the day that is ending (Spark quotas).
import { usageDay, type writeUsage } from '../data/usage'
import type { RuntimeStatus } from '../data/types'

type Usage = RuntimeStatus['looms'][number]['usage']

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const FINAL_MS = DAY_MS - 30_000   // 23:59:30 UTC into the day

/** The first write slot after `nowMs`: the next UTC hour, or 23:59:30 UTC when that comes first. */
export function nextUsageWriteAt(nowMs: number): number {
  const nextHour = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS
  const final = Math.floor(nowMs / DAY_MS) * DAY_MS + FINAL_MS
  return nowMs < final && final < nextHour ? final : nextHour
}

const sameUsage = (a: Usage, b: Usage) => a.day === b.day && a.requestsServed === b.requestsServed
  && a.tokensServed === b.tokensServed && a.requestsMade === b.requestsMade

/** Runs until the returned function is called. A failed write stays pending until the next slot. */
export function startUsageWriter(o: {
  uid: string; getStatus: () => RuntimeStatus | null; write: typeof writeUsage; now?: () => number
}): () => void {
  const now = o.now ?? (() => Date.now())
  const written = new Map<string, Usage>()                           // by loom: the last successful write
  const sending = new Map<string, Usage>()                           // by loom: a write still in flight
  const attempted = new Map<string, { day: string; at: number }>()   // by loom: the doc last sent, and when
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  const runSlot = (slotAt: number, at: number) => {
    const status = o.getStatus()
    if (status === null) return
    const dayEnding = slotAt % DAY_MS === FINAL_MS ? usageDay(new Date(slotAt)) : null
    for (const { loomId, usage } of status.looms) {
      const done = written.get(loomId)
      const inFlight = sending.get(loomId)
      if ((done && sameUsage(done, usage)) || (inFlight && sameUsage(inFlight, usage))) continue
      const last = attempted.get(loomId)
      if (last && last.day === usage.day && at - last.at < HOUR_MS && usage.day !== dayEnding) continue
      const u: Usage = { day: usage.day, requestsServed: usage.requestsServed, tokensServed: usage.tokensServed, requestsMade: usage.requestsMade }
      attempted.set(loomId, { day: u.day, at })
      sending.set(loomId, u)
      o.write(loomId, o.uid, u)
        .then(() => {
          written.set(loomId, u)
        }, (e: unknown) => console.warn('Writing usage failed', e))
        .finally(() => {
          if (sending.get(loomId) === u) sending.delete(loomId)
        })
    }
  }

  // A timer can fire a little early, or late after the host slept: the slot is the one it was set for, and the
  // write time is never before it.
  const schedule = (from: number) => {
    const slotAt = nextUsageWriteAt(from)
    timer = setTimeout(() => {
      if (stopped) return
      const at = Math.max(now(), slotAt)
      runSlot(slotAt, at)
      schedule(at)
    }, Math.max(0, slotAt - now()))
  }
  schedule(now())

  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
