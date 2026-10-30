import { doc, runTransaction, serverTimestamp } from 'firebase/firestore'
import { dataContext, type DataContext } from './context'
import type { UserDoc } from './types'

/** Creates `users/{uid}` with `createdAt` when it is missing, and updates `displayName` when it changed. */
export async function ensureUserDoc(uid: string, displayName: string, ctx: DataContext = dataContext()): Promise<void> {
  const ref = doc(ctx.db, 'users', uid)
  await runTransaction(ctx.db, async (tx) => {
    const snap = await tx.get(ref)
    if (!snap.exists()) {
      tx.set(ref, { displayName, createdAt: serverTimestamp() })
    } else if ((snap.data() as UserDoc).displayName !== displayName) {
      tx.update(ref, { displayName })
    }
  })
}
