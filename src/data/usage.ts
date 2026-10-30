import { collection, doc, onSnapshot, query, serverTimestamp, setDoc, where } from 'firebase/firestore'
import { dataContext, type DataContext, type SubOpts, type Unsubscribe } from './context'
import type { UsageDoc } from './types'

/** The UTC day, `yyyy-mm-dd`; the same as the Rust core's `utc_day`. */
export function usageDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Every member's usage doc for `day` in one loom. */
export function subscribeUsageForDay(loomId: string, day: string, cb: (u: UsageDoc[]) => void, opts: SubOpts = {}): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(
    query(collection(db, 'looms', loomId, 'usage'), where('day', '==', day)),
    (snap) => cb(snap.docs.map((d) => d.data({ serverTimestamps: 'estimate' }) as UsageDoc)),
    opts.onError ?? console.warn,
  )
}

/** Writes `usage/{day}_{uid}` with the whole day's totals. The caller sets the cadence: at most hourly. */
export async function writeUsage(
  loomId: string, uid: string, u: Pick<UsageDoc, 'day' | 'requestsServed' | 'tokensServed' | 'requestsMade'>,
  ctx: DataContext = dataContext(),
): Promise<void> {
  await setDoc(doc(ctx.db, 'looms', loomId, 'usage', `${u.day}_${uid}`), {
    uid, day: u.day, requestsServed: u.requestsServed, tokensServed: u.tokensServed, requestsMade: u.requestsMade,
    updatedAt: serverTimestamp(),
  })
}
