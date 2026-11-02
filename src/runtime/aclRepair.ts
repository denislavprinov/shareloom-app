// When to repair the `/acl` entry of a loom the owner's running app sees drifted. Pure scheduling; the hook is
// `useAclRepair` (src/views/common/background.ts).

/** A mirror still retrying gets the first go: refused attempts take 31 s (`ACL_RETRY_DELAYS_MS`). */
export const ACL_REPAIR_AFTER_MS = 35_000
export const ACL_REPAIR_RETRY_MS = 60_000

export interface AclRepairer {
  /** The looms drifted now. A loom that left the set is no longer repaired. */
  update(drifted: ReadonlySet<string>): void
  stop(): void
}

/** At most one repair per loom at a time, tried again every `retryMs` for as long as the loom stays drifted. */
export function createAclRepairer(
  io: { repair(loomId: string): Promise<unknown> }, opts: { firstMs?: number; retryMs?: number } = {},
): AclRepairer {
  const firstMs = opts.firstMs ?? ACL_REPAIR_AFTER_MS
  const retryMs = opts.retryMs ?? ACL_REPAIR_RETRY_MS
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const running = new Set<string>()
  let drifted: ReadonlySet<string> = new Set()
  let stopped = false

  const schedule = (loomId: string, ms: number) => {
    timers.set(loomId, setTimeout(() => {
      timers.delete(loomId)
      running.add(loomId)
      io.repair(loomId)
        .catch((e: unknown) => console.warn(`Repairing /acl for ${loomId} failed`, e))
        .finally(() => {
          running.delete(loomId)
          if (!stopped && drifted.has(loomId)) schedule(loomId, retryMs)
        })
    }, ms))
  }

  return {
    update(next) {
      if (stopped) return
      drifted = next
      for (const [loomId, timer] of timers) {
        if (next.has(loomId)) continue
        clearTimeout(timer)
        timers.delete(loomId)
      }
      for (const loomId of next) {
        if (!timers.has(loomId) && !running.has(loomId)) schedule(loomId, firstMs)
      }
    },
    stop() {
      stopped = true
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    },
  }
}
