import {
  collection, doc, getDoc, getDocs, increment, limit, onSnapshot, orderBy, query, runTransaction, serverTimestamp, updateDoc,
  where, writeBatch, type DocumentSnapshot,
} from 'firebase/firestore'
import { generateLoomId } from '../checks/loomId'
import { mirrorAcl } from './acl'
import { dataContext, type DataContext, type SubOpts, type Unsubscribe } from './context'
import { DataError } from './errors'
import { layoutOf } from './layout'
import { subscribeMyMemberships, tenthsOf } from './members'
import type { Layout, Loom, LoomDoc, MachineSnapshot, Member, MemberDoc, Minimums } from './types'

export type NewLoom = Pick<LoomDoc, 'name' | 'description' | 'modelId' | 'network' | 'layout' | 'visibility' | 'cap'>

export type MemberSeed = {
  uid: string; displayName: string; machine: MachineSnapshot; nodeId: string; city: string | null
  given: { memoryGB: number; computePct: number } | null
}

export type LoomPatch = Partial<Pick<LoomDoc, 'name' | 'description' | 'visibility' | 'cap'>>

/** What a new loom stores as `minimums`: the new app never reads it, and an old app reading the loom would throw without it. */
export const LEGACY_MINIMUMS_STUB: Minimums = {
  cpuCores: 1, gpu: 'none', vramGB: null, ramGB: 1, os: ['macos', 'windows', 'linux'], downMbps: null, upMbps: null, latencyMs: null,
}

/** The memory the loom's members give together, in GB. A loom from before the total reads as 0. */
export function givenTotalGB(loom: Pick<LoomDoc, 'givenTotalTenths'>): number {
  return (loom.givenTotalTenths ?? 0) / 10
}

/** The loom with its ID; a doc from before `layout` reads as `layoutOf` says (copies on internet, split on lan). */
const toLoom = (snap: DocumentSnapshot): Loom => {
  const data = snap.data({ serverTimestamps: 'estimate' }) as Omit<LoomDoc, 'layout'> & { layout?: Layout }
  return { ...data, layout: layoutOf(data), id: snap.id }
}

/**
 * The member doc for `seed`, without `joinedAt`: the six machine fields the rules allow and the amounts when the seed
 * has them, nothing else of the seed.
 */
export function memberDocFrom(seed: MemberSeed, role: MemberDoc['role']): Omit<MemberDoc, 'joinedAt'> {
  const { machineId, name, os, cpuModel, gpuModel, ramGB, usableModelMemoryGB } = seed.machine
  return {
    uid: seed.uid, role, displayName: seed.displayName, machineId, nodeId: seed.nodeId,
    machine: { name, os, cpuModel, gpuModel, ramGB, usableModelMemoryGB }, city: seed.city,
    ...(seed.given && { givenMemoryGB: seed.given.memoryGB, computePct: seed.given.computePct }),
  }
}

/** Creates the loom and its owner member in one batch, fires the `/acl` mirror and returns the loom ID. */
export async function createLoom(
  input: NewLoom, owner: MemberSeed, ctx: DataContext = dataContext(),
  opts: { newId?: () => string; aclDelaysMs?: readonly number[] } = {},
): Promise<string> {
  const id = (opts.newId ?? generateLoomId)()
  const batch = writeBatch(ctx.db)
  batch.set(doc(ctx.db, 'looms', id), {
    name: input.name.trim(), description: input.description.trim(), modelId: input.modelId, network: input.network,
    layout: input.network === 'lan' ? 'split' : input.layout,   // lan always splits
    visibility: input.visibility, cap: input.cap, memberCount: 1, minimums: LEGACY_MINIMUMS_STUB,
    givenTotalTenths: tenthsOf(owner.given?.memoryGB ?? 0), ownerUid: owner.uid, ownerName: owner.displayName, status: 'open',
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  })
  batch.set(doc(ctx.db, 'looms', id, 'members', owner.uid), { ...memberDocFrom(owner, 'owner'), joinedAt: serverTimestamp() })
  await batch.commit()
  void mirrorAcl({ kind: 'create', loomId: id, ownerUid: owner.uid }, ctx, opts.aclDelaysMs)
  return id
}

/**
 * The one-time stamp of a member doc from before amounts; does nothing when the doc already has one. Reads only the
 * member doc and moves the total by `increment`, with no `updatedAt`: `stampTotal` lets the loom change only the total,
 * and a literal total would go stale when another membership write lands. A concurrent second stamp rejects with
 * `permission-denied` (the rule refuses the loser and `runTransaction` doesn't retry that), and the total stays right.
 */
export async function stampGiven(
  loomId: string, uid: string, amounts: { memoryGB: number; computePct: number }, ctx: DataContext = dataContext(),
): Promise<void> {
  const memberRef = doc(ctx.db, 'looms', loomId, 'members', uid)
  await runTransaction(ctx.db, async (tx) => {
    const member = (await tx.get(memberRef)).data() as MemberDoc | undefined
    if (member?.givenMemoryGB !== undefined) return
    tx.update(memberRef, { givenMemoryGB: amounts.memoryGB, computePct: amounts.computePct })
    tx.update(doc(ctx.db, 'looms', loomId), { givenTotalTenths: increment(tenthsOf(amounts.memoryGB)) })
  })
}

export async function getLoom(id: string, ctx: DataContext = dataContext()): Promise<Loom | null> {
  const snap = await getDoc(doc(ctx.db, 'looms', id))
  return snap.exists() ? toLoom(snap) : null
}

export function subscribeLoom(id: string, cb: (l: Loom | null) => void, opts: SubOpts = {}): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(doc(db, 'looms', id), (snap) => cb(snap.exists() ? toLoom(snap) : null), opts.onError ?? console.warn)
}

/**
 * The looms I own or belong to, with my role and member doc: my memberships plus one loom listener each. Emits once
 * every loom has had its first snapshot, and on every change to my member doc (a stamp, a move), and drops the listener
 * of a loom that left my memberships.
 */
export function subscribeMyLooms(
  uid: string, cb: (e: { loom: Loom; role: MemberDoc['role']; member: Member }[]) => void, opts: SubOpts = {},
): Unsubscribe {
  type Entry = { member: Member; loom: Loom | null | undefined; unsubscribe: Unsubscribe }   // loom undefined: no snapshot yet
  const looms = new Map<string, Entry>()
  const emit = () => {
    const entries = [...looms.values()]
    if (entries.some((e) => e.loom === undefined)) return
    cb(entries.flatMap((e) => (e.loom ? [{ loom: e.loom, role: e.member.role, member: e.member }] : [])))
  }
  const stopMemberships = subscribeMyMemberships(uid, (memberships) => {
    const current = new Set(memberships.map((m) => m.loomId))
    for (const [id, entry] of looms) {
      if (current.has(id)) continue
      entry.unsubscribe()
      looms.delete(id)
    }
    for (const { loomId, member } of memberships) {
      const known = looms.get(loomId)
      if (known) {
        known.member = member
        continue
      }
      const entry: Entry = { member, loom: undefined, unsubscribe: () => {} }
      looms.set(loomId, entry)
      entry.unsubscribe = subscribeLoom(loomId, (l) => {
        entry.loom = l
        emit()
      }, {
        ...opts,
        onError: (e) => {
          entry.loom = null   // left out, so a failed listener doesn't hold back every later emit
          ;(opts.onError ?? console.warn)(e)
          emit()
        },
      })
    }
    emit()
  }, opts)
  return () => {
    stopMemberships()
    for (const entry of looms.values()) entry.unsubscribe()
    looms.clear()
  }
}

/**
 * Hands the loom to member `toUid` in one transaction: the loom, both roles and `ownerUid` on the pending requests
 * read before it. Then fires the mirror that hands `/acl` owner over. A request created in between keeps the old
 * `ownerUid`: the new owner still sees it in `subscribePendingRequests`, only the cross-loom badge misses it.
 */
export async function transferOwnership(id: string, toUid: string, ctx: DataContext = dataContext()): Promise<void> {
  const pending = await getDocs(query(collection(ctx.db, 'looms', id, 'requests'), where('status', '==', 'pending')))
  const loomRef = doc(ctx.db, 'looms', id)
  const toRef = doc(ctx.db, 'looms', id, 'members', toUid)
  await runTransaction(ctx.db, async (tx) => {
    const loomSnap = await tx.get(loomRef)
    const toSnap = await tx.get(toRef)
    if (!loomSnap.exists()) throw new DataError('not-found')
    const to = toSnap.data() as MemberDoc | undefined
    if (to?.role !== 'member') throw new DataError('not-found')
    const from = (loomSnap.data() as LoomDoc).ownerUid
    tx.update(loomRef, { ownerUid: toUid, ownerName: to.displayName, updatedAt: serverTimestamp() })
    tx.update(doc(ctx.db, 'looms', id, 'members', from), { role: 'member' })
    tx.update(toRef, { role: 'owner' })
    for (const request of pending.docs) tx.update(request.ref, { ownerUid: toUid })
  })
  void mirrorAcl({ kind: 'owner', loomId: id, uid: toUid }, ctx)
}

/** Public open internet looms, newest first: the three filters the list rule requires. */
export function subscribePublicLooms(cb: (l: Loom[]) => void, opts: SubOpts & { max?: number } = {}): Unsubscribe {
  const { db } = opts.ctx ?? dataContext()
  return onSnapshot(
    query(collection(db, 'looms'), where('visibility', '==', 'public'), where('status', '==', 'open'),
      where('network', '==', 'internet'), orderBy('createdAt', 'desc'), limit(opts.max ?? 100)),
    (snap) => cb(snap.docs.map(toLoom)),
    opts.onError ?? console.warn,
  )
}

/** The owner's settings change. The rules reject a `cap` below `memberCount`. */
export async function updateLoom(id: string, patch: LoomPatch, ctx: DataContext = dataContext()): Promise<void> {
  await updateDoc(doc(ctx.db, 'looms', id), { ...patch, updatedAt: serverTimestamp() })
}

/** Closes the loom, then fires the mirror that drops its `/acl`. */
export async function closeLoom(id: string, ctx: DataContext = dataContext()): Promise<void> {
  await updateDoc(doc(ctx.db, 'looms', id), { status: 'closed', updatedAt: serverTimestamp() })
  void mirrorAcl({ kind: 'drop', loomId: id }, ctx)
}
