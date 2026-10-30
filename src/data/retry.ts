// The `/acl` mirror's retry schedule: 31 s in all, then it gives up and the next launch's reconcile repairs it.
export const ACL_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000]

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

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
