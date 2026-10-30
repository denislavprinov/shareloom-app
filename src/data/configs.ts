import { collection, doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { dataContext, type DataContext, type SubOpts, type Unsubscribe } from './context'
import type { ModelConfig } from './types'

/** This machine's model config per loom, keyed by loom ID. */
export function subscribeConfigs(
  uid: string, machineId: string, cb: (byLoom: Record<string, ModelConfig>) => void, opts: SubOpts = {},
): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(
    collection(db, 'users', uid, 'machines', machineId, 'configs'),
    (snap) => cb(Object.fromEntries(snap.docs.map((d) => [d.id, d.data({ serverTimestamps: 'estimate' }) as ModelConfig]))),
    opts.onError ?? console.warn,
  )
}

/** Throws `RangeError` unless `gpuCapPct` is an integer 10–100 and `memoryGB > 0`. */
export async function saveConfig(
  uid: string, machineId: string, loomId: string, c: Omit<ModelConfig, 'updatedAt'>, ctx: DataContext = dataContext(),
): Promise<void> {
  if (!Number.isInteger(c.gpuCapPct) || c.gpuCapPct < 10 || c.gpuCapPct > 100) {
    throw new RangeError(`gpuCapPct must be an integer from 10 to 100, got ${c.gpuCapPct}`)
  }
  if (!(c.memoryGB > 0)) throw new RangeError(`memoryGB must be above 0, got ${c.memoryGB}`)
  await setDoc(doc(ctx.db, 'users', uid, 'machines', machineId, 'configs', loomId), {
    memoryGB: c.memoryGB, gpuCapPct: c.gpuCapPct, runWhen: c.runWhen, paused: c.paused, updatedAt: serverTimestamp(),
  })
}
