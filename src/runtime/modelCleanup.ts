// After a leave or a removal, the model files no remaining loom of mine uses are deleted, once the server confirms
// the membership is gone (a loom can also drop out of the local listener for a moment).
import { doc, getDocFromServer } from 'firebase/firestore'
import { dataContext } from '../data/context'

/**
 * Whether `uid` is no longer a member of `loomId`, by the server. A removed member can't read the members list any
 * more, so `permission-denied` is the usual answer; a missing doc also counts. Any other error (offline) is false.
 */
export async function confirmLeft(loomId: string, uid: string): Promise<boolean> {
  try {
    const snap = await getDocFromServer(doc(dataContext().db, 'looms', loomId, 'members', uid))
    return !snap.exists()
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === 'permission-denied'
  }
}

/** The models of the looms left that none of the remaining looms uses, each once. */
export function modelsToDelete(gone: { loomId: string; modelId: string }[], remaining: { modelId: string }[]): string[] {
  const used = new Set(remaining.map((r) => r.modelId))
  return [...new Set(gone.map((g) => g.modelId))].filter((modelId) => !used.has(modelId))
}
