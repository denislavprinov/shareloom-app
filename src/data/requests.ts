import {
  collection, collectionGroup, doc, getDoc, onSnapshot, query, runTransaction, serverTimestamp, setDoc, updateDoc, where,
  type DocumentSnapshot, type Firestore,
} from 'firebase/firestore'
import { mirrorAcl } from './acl'
import { dataContext, type DataContext, type SubOpts, type Unsubscribe } from './context'
import { DataError } from './errors'
import { getLoom, memberDocFrom } from './looms'
import type { JoinRequest, JoinRequestDoc, LoomDoc } from './types'

export const REREQUEST_AFTER_MS = 24 * 3600 * 1000

const loomRef = (db: Firestore, loomId: string) => doc(db, 'looms', loomId)
const requestRef = (db: Firestore, loomId: string, uid: string) => doc(db, 'looms', loomId, 'requests', uid)

const toRequest = (snap: DocumentSnapshot): JoinRequest => ({
  ...(snap.data({ serverTimestamps: 'estimate' }) as JoinRequestDoc), uid: snap.id, loomId: snap.ref.parent.parent?.id ?? '',
})

const isDenied = (e: unknown): boolean => (e as { code?: string } | null)?.code === 'permission-denied'

/** When a declined request may be sent again: `decidedAt` + 24 h. Null otherwise; the caller handles pending and approved. */
export function canRequestAgainAt(req: JoinRequestDoc | null): Date | null {
  if (req?.status !== 'declined' || !req.decidedAt) return null
  return new Date(req.decidedAt.toMillis() + REREQUEST_AFTER_MS)
}

/** Creates or re-opens `requests/{uid}` with one `setDoc`, after the checks and the loom's status. */
export async function sendJoinRequest(
  loomId: string, uid: string, r: Pick<JoinRequestDoc, 'displayName' | 'nodeId' | 'machine' | 'checks'>,
  ctx: DataContext = dataContext(),
): Promise<void> {
  if (Object.values(r.checks).some((c) => c && !c.pass)) throw new DataError('checks-failed')
  const loom = await getLoom(loomId, ctx)
  if (!loom) throw new DataError('not-found')
  if (loom.status === 'closed') throw new DataError('loom-closed')
  await setDoc(requestRef(ctx.db, loomId, uid), {
    uid, ownerUid: loom.ownerUid, status: 'pending', displayName: r.displayName, nodeId: r.nodeId, machine: r.machine,
    checks: r.checks, allPass: true, createdAt: serverTimestamp(), decidedAt: null,
  })
}

export async function withdrawJoinRequest(loomId: string, uid: string, ctx: DataContext = dataContext()): Promise<void> {
  await updateDoc(requestRef(ctx.db, loomId, uid), { status: 'withdrawn' })
}

export async function declineJoinRequest(loomId: string, uid: string, ctx: DataContext = dataContext()): Promise<void> {
  await updateDoc(requestRef(ctx.db, loomId, uid), { status: 'declined', decidedAt: serverTimestamp() })
}

/** One approval transaction: the request, the member doc and `memberCount + 1`, after re-reading the loom and request. */
function approveOnce(loomId: string, uid: string, ctx: DataContext): Promise<void> {
  const loomDoc = loomRef(ctx.db, loomId)
  const requestDoc = requestRef(ctx.db, loomId, uid)
  return runTransaction(ctx.db, async (tx) => {
    const loomSnap = await tx.get(loomDoc)
    const requestSnap = await tx.get(requestDoc)
    if (!loomSnap.exists()) throw new DataError('not-found')
    const loom = loomSnap.data() as LoomDoc
    if (loom.status !== 'open') throw new DataError('loom-closed')
    const request = requestSnap.data() as JoinRequestDoc | undefined
    if (request?.status !== 'pending') throw new DataError('not-pending')
    if (loom.memberCount >= loom.cap) throw new DataError('loom-full')
    tx.update(requestDoc, { status: 'approved', decidedAt: serverTimestamp() })
    tx.set(doc(ctx.db, 'looms', loomId, 'members', uid),
      { ...memberDocFrom({ ...request, city: null }, 'member'), joinedAt: serverTimestamp() })
    tx.update(loomDoc, { memberCount: loom.memberCount + 1 })
  })
}

/**
 * Approves a pending request, then fires the `/acl` mirror. Two approvals racing for the last seat: the loser's commit
 * is refused with `permission-denied` (its `memberCount + 1` is stale) and not retried, so it is re-checked here:
 * `loom-full` when full, `not-pending` when the request was decided meanwhile, else one more attempt with a fresh count.
 */
export async function approveJoinRequest(loomId: string, r: Pick<JoinRequest, 'uid'>, ctx: DataContext = dataContext()): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await approveOnce(loomId, r.uid, ctx)
      break
    } catch (e) {
      if (!isDenied(e)) throw e
      const [loomSnap, requestSnap] = await Promise.all([getDoc(loomRef(ctx.db, loomId)), getDoc(requestRef(ctx.db, loomId, r.uid))])
      const loom = loomSnap.data() as LoomDoc | undefined
      if (loom && loom.memberCount >= loom.cap) throw new DataError('loom-full')
      if (requestSnap.exists() && (requestSnap.data() as JoinRequestDoc).status !== 'pending') throw new DataError('not-pending')
      if (attempt > 1) throw e
    }
  }
  void mirrorAcl({ kind: 'add', loomId, uid: r.uid }, ctx)
}

export function subscribeMyRequest(
  loomId: string, uid: string, cb: (r: JoinRequest | null) => void, opts: SubOpts = {},
): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(requestRef(db, loomId, uid), (snap) => cb(snap.exists() ? toRequest(snap) : null),
    opts.onError ?? console.warn)
}

/** My pending requests across looms: the collection group allows only `uid == me`, so the status filter is local. */
export function subscribeMyPendingRequests(uid: string, cb: (r: JoinRequest[]) => void, opts: SubOpts = {}): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(
    query(collectionGroup(db, 'requests'), where('uid', '==', uid)),
    (snap) => cb(snap.docs.map(toRequest).filter((r) => r.status === 'pending')),
    opts.onError ?? console.warn,
  )
}

/** The owner's pending requests for one loom, oldest first. */
export function subscribePendingRequests(loomId: string, cb: (r: JoinRequest[]) => void, opts: SubOpts = {}): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(
    query(collection(db, 'looms', loomId, 'requests'), where('status', '==', 'pending')),
    (snap) => cb(snap.docs.map(toRequest).sort((a, b) => a.createdAt.toMillis() - b.createdAt.toMillis())),
    opts.onError ?? console.warn,
  )
}

/** The pending requests across every loom `ownerUid` owns: the owner's badge (invariant 9a). */
export function subscribeOwnerPendingRequests(ownerUid: string, cb: (r: JoinRequest[]) => void, opts: SubOpts = {}): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(
    query(collectionGroup(db, 'requests'), where('ownerUid', '==', ownerUid), where('status', '==', 'pending')),
    (snap) => cb(snap.docs.map(toRequest)),
    opts.onError ?? console.warn,
  )
}
