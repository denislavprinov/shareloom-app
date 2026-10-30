import {
  collection, collectionGroup, doc, increment, onSnapshot, query, updateDoc, where, writeBatch, type DocumentSnapshot,
} from 'firebase/firestore'
import { mirrorAcl } from './acl'
import { dataContext, type DataContext, type SubOpts, type Unsubscribe } from './context'
import type { Member, MemberDoc } from './types'

const toMember = (snap: DocumentSnapshot): Member => ({ ...(snap.data({ serverTimestamps: 'estimate' }) as MemberDoc), uid: snap.id })

export function subscribeMembers(loomId: string, cb: (m: Member[]) => void, opts: SubOpts = {}): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(collection(db, 'looms', loomId, 'members'), (snap) => cb(snap.docs.map(toMember)),
    opts.onError ?? console.warn)
}

/** My member doc in every loom I belong to: the collection group allows only `uid == me`. */
export function subscribeMyMemberships(
  uid: string, cb: (m: { loomId: string; member: Member }[]) => void, opts: SubOpts = {},
): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(
    query(collectionGroup(db, 'members'), where('uid', '==', uid)),
    (snap) => cb(snap.docs.flatMap((d) => {
      const loomId = d.ref.parent.parent?.id
      return loomId ? [{ loomId, member: toMember(d) }] : []
    })),
    opts.onError ?? console.warn,
  )
}

/** The leave/remove batch: the member doc, `memberCount - 1` and the request go together; then the `/acl` mirror. */
async function dropMember(loomId: string, uid: string, ctx: DataContext): Promise<void> {
  const batch = writeBatch(ctx.db)
  batch.delete(doc(ctx.db, 'looms', loomId, 'members', uid))
  batch.update(doc(ctx.db, 'looms', loomId), { memberCount: increment(-1) })
  batch.delete(doc(ctx.db, 'looms', loomId, 'requests', uid))
  await batch.commit()
  void mirrorAcl({ kind: 'remove', loomId, uid }, ctx)
}

/** The owner removes a member. Deleting the request lets them request again. */
export async function removeMember(loomId: string, uid: string, ctx: DataContext = dataContext()): Promise<void> {
  await dropMember(loomId, uid, ctx)
}

/** A member leaves. The owner can't: they transfer ownership or close the loom. */
export async function leaveLoom(loomId: string, uid: string, ctx: DataContext = dataContext()): Promise<void> {
  await dropMember(loomId, uid, ctx)
}

/** My own machine fields on my member doc; the rules allow nothing else. */
export async function updateMyMember(
  loomId: string, uid: string, patch: Partial<Pick<MemberDoc, 'machineId' | 'nodeId' | 'machine' | 'city'>>,
  ctx: DataContext = dataContext(),
): Promise<void> {
  await updateDoc(doc(ctx.db, 'looms', loomId, 'members', uid), patch)
}
