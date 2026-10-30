import { doc, getDoc, runTransaction, serverTimestamp, type Firestore } from 'firebase/firestore'
import { dataContext, type DataContext } from './context'
import type { MachineDoc, MachineSnapshot } from './types'

const machineRef = (db: Firestore, uid: string, machineId: string) => doc(db, 'users', uid, 'machines', machineId)

export async function getMachine(uid: string, machineId: string, ctx: DataContext = dataContext()): Promise<MachineDoc | null> {
  const snap = await getDoc(machineRef(ctx.db, uid, machineId))
  return snap.exists() ? (snap.data() as MachineDoc) : null
}

/** Writes the whole machine doc: keeps `createdAt` once it exists and sets `updatedAt` on every save. */
export async function saveMachine(
  uid: string, machineId: string, m: MachineSnapshot & { nodeId: string }, ctx: DataContext = dataContext(),
): Promise<void> {
  const ref = machineRef(ctx.db, uid, machineId)
  await runTransaction(ctx.db, async (tx) => {
    const snap = await tx.get(ref)
    const createdAt = (snap.data() as MachineDoc | undefined)?.createdAt ?? serverTimestamp()
    tx.set(ref, { ...m, createdAt, updatedAt: serverTimestamp() })
  })
}
