// The `/acl` mirror's retry schedule: 31 s in all when every attempt is refused, then it gives up, and the owner's
// running app (`useAclRepair`) or its next launch's reconcile repairs it.
export const ACL_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000]

/** How long an `/acl` read or write may go unanswered: RTDB never fails a write it can't send, it holds on to it. */
export const ACL_TIMEOUT_MS = 10_000

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Settles as `p` does, or rejects once `ms` have passed. `p` itself carries on. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    p.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/** One attempt, plus one more after each delay; rethrows the last attempt's error. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  delaysMs: readonly number[] = ACL_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<T> {
  for (const ms of delaysMs) {
    try {
      return await fn()
    } catch {
      await sleep(ms)
    }
  }
  return fn()
}
