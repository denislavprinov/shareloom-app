// The `/acl` mirror of Firestore membership, which the RTDB presence and head rules read. It is best effort: callers
// fire `mirrorAcl` without awaiting it, and `reconcileAcl` repairs what a mirror gave up on at the next launch.
import { child, get, ref, remove, set, update } from 'firebase/database'
import { collection, collectionGroup, doc, getDoc, getDocs, query, where } from 'firebase/firestore'
import { retainRealtime } from './connection'
import { dataContext, type DataContext } from './context'
import { ACL_RETRY_DELAYS_MS, withRetry } from './retry'
import type { LoomDoc } from './types'

export type AclOp =
  | { kind: 'create'; loomId: string; ownerUid: string }
  | { kind: 'add' | 'remove' | 'owner'; loomId: string; uid: string }
  | { kind: 'drop'; loomId: string }

export type AclReport = { checked: string[]; fixed: string[]; failed: { loomId: string; reason: string }[] }

type AclEntry = { owner?: string; members?: Record<string, true> }

const OWNED_BY_OTHER = 'acl-owned-by-other'

/** The error's `code`, else its message: RTDB writes reject with a code, a denied `get()` with only a message. */
const reasonOf = (e: unknown): string =>
  (e as { code?: string } | null)?.code ?? (e as Error | null)?.message ?? String(e)

const isDenied = (e: unknown): boolean => /permission.?denied/i.test(reasonOf(e))

/** One attempt. Only these shapes pass the rules: a whole-object `set` on `acl/{id}` is denied. */
export async function writeAcl(op: AclOp, ctx: DataContext = dataContext()): Promise<void> {
  const entry = ref(ctx.rtdb, `acl/${op.loomId}`)
  switch (op.kind) {
    case 'create':
      return update(entry, { owner: op.ownerUid, [`members/${op.ownerUid}`]: true })
    case 'add':
      return set(child(entry, `members/${op.uid}`), true)
    case 'remove':
      return remove(child(entry, `members/${op.uid}`))
    case 'owner':   // adds the new owner to members in the same write, since the owner rule checks members after it
      return update(entry, { [`members/${op.uid}`]: true, owner: op.uid })
    case 'drop':
      return remove(entry)
  }
}

/** Retries `writeAcl` with RTDB retained; never rejects. Resolves false, with a warning, once the last retry fails. */
export async function mirrorAcl(op: AclOp, ctx?: DataContext, delaysMs: readonly number[] = ACL_RETRY_DELAYS_MS): Promise<boolean> {
  let release: (() => void) | undefined
  try {
    const c = ctx ?? dataContext()
    release = retainRealtime(c)
    await withRetry(() => writeAcl(op, c), delaysMs)
    return true
  } catch (e) {
    console.warn(`/acl ${op.kind} for ${op.loomId} failed after ${delaysMs.length + 1} attempts; the next launch's reconcile repairs it`, e)
    return false
  } finally {
    try {
      release?.()
    } catch {
      // The app was deleted while the mirror ran (a closed test client, a signed-out session): nothing to release.
    }
  }
}

/** `acl/{id}` as I can read it; `'denied'` when another uid holds it and I'm not in its members. */
async function readAcl(loomId: string, ctx: DataContext): Promise<AclEntry | null | 'denied'> {
  try {
    return (await get(ref(ctx.rtdb, `acl/${loomId}`))).val() as AclEntry | null
  } catch (e) {
    if (isDenied(e)) return 'denied'
    throw e
  }
}

/** Brings one loom's `/acl` in line with Firestore, where `uid` is allowed to. */
async function reconcileLoom(loomId: string, uid: string, ctx: DataContext): Promise<'unchanged' | 'fixed' | typeof OWNED_BY_OTHER> {
  const snap = await getDoc(doc(ctx.db, 'looms', loomId))
  if (!snap.exists()) return 'unchanged'
  const loom = snap.data() as LoomDoc
  const iOwn = loom.ownerUid === uid
  const acl = await readAcl(loomId, ctx)
  if (acl === 'denied' || (acl?.owner !== undefined && acl.owner !== uid)) return iOwn ? OWNED_BY_OTHER : 'unchanged'

  if (iOwn && loom.status === 'closed') {
    if (acl === null) return 'unchanged'
    await writeAcl({ kind: 'drop', loomId }, ctx)
    return 'fixed'
  }
  if (!iOwn && acl?.owner !== uid) return 'unchanged'   // the owner's app reconciles it

  // From here I hold `/acl` owner (or claim it), so members are synced first; after a hand-over I can't change them.
  let fixed = false
  const inAcl = new Set(Object.keys(acl?.members ?? {}))
  if (acl?.owner !== uid) {
    await writeAcl({ kind: 'create', loomId, ownerUid: uid }, ctx)
    inAcl.add(uid)
    fixed = true
  }
  const members = new Set((await getDocs(collection(ctx.db, 'looms', loomId, 'members'))).docs.map((d) => d.id))
  for (const m of members) {
    if (inAcl.has(m)) continue
    await writeAcl({ kind: 'add', loomId, uid: m }, ctx)
    fixed = true
  }
  for (const m of inAcl) {
    if (members.has(m)) continue
    await writeAcl({ kind: 'remove', loomId, uid: m }, ctx)
    fixed = true
  }
  if (!iOwn) {   // a transfer whose mirror failed
    await writeAcl({ kind: 'owner', loomId, uid: loom.ownerUid }, ctx)
    fixed = true
  }
  return fixed ? 'fixed' : 'unchanged'
}

/** Checks `/acl` for each loom `uid` is a member of and repairs what it can; one write attempt each. */
export async function reconcileAcl(uid: string, ctx: DataContext = dataContext()): Promise<AclReport> {
  const mine = await getDocs(query(collectionGroup(ctx.db, 'members'), where('uid', '==', uid)))
  const report: AclReport = { checked: [], fixed: [], failed: [] }
  const release = retainRealtime(ctx)
  try {
    for (const m of mine.docs) {
      const loomId = m.ref.parent.parent?.id
      if (!loomId) continue
      report.checked.push(loomId)
      try {
        const outcome = await reconcileLoom(loomId, uid, ctx)
        if (outcome === 'fixed') report.fixed.push(loomId)
        else if (outcome === OWNED_BY_OTHER) report.failed.push({ loomId, reason: OWNED_BY_OTHER })
      } catch (e) {
        report.failed.push({ loomId, reason: reasonOf(e) })
      }
    }
  } finally {
    release()
  }
  return report
}
