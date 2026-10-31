// Live presence (`/presence/{loomId}/{machineId}`) and the lan head election (`/head/{loomId}`). Presence is written
// on change only, at most once a minute per machine (Spark quotas), and `onDisconnect` removes both nodes.
import {
  get, onDisconnect, onValue, ref, remove, runTransaction, serverTimestamp, set,
} from 'firebase/database'
import { retainRealtime } from './connection'
import { dataContext, type DataContext, type SubOpts, type Unsubscribe } from './context'
import type { Head, Presence } from './types'

export type PresenceInput = Omit<Presence, 'uid' | 'lastSeen'>

export const PRESENCE_MIN_INTERVAL_MS = 60_000

/** Clamped to 0–1 and rounded to 0.1, as the spec stores it; the rules deny anything outside 0–1. */
export function roundLoad(load: number): number {
  if (!Number.isFinite(load)) return 0
  return Math.round(Math.min(1, Math.max(0, load)) * 10) / 10
}

const sameLayers = (a: PresenceInput['layers'], b: PresenceInput['layers']): boolean =>
  a === b || (a !== null && b !== null && a[0] === b[0] && a[1] === b[1])

/** The spec names state and load; layer assignment and the head election also need memory, layers and address. */
export function presenceChanged(prev: PresenceInput, next: PresenceInput): boolean {
  return prev.state !== next.state
    || prev.givenMemoryGB !== next.givenMemoryGB
    || !sameLayers(prev.layers, next.layers)
    || prev.nodeAddr !== next.nodeAddr
    || roundLoad(prev.load) !== roundLoad(next.load)
    || prev.standby !== next.standby
}

export type PresenceDecision = { kind: 'now' } | { kind: 'later'; at: number } | { kind: 'skip' }

export function decidePresenceWrite(
  last: { at: number; value: PresenceInput } | null, next: PresenceInput, now: number,
  minIntervalMs = PRESENCE_MIN_INTERVAL_MS,
): PresenceDecision {
  if (last === null) return { kind: 'now' }
  if (!presenceChanged(last.value, next)) return { kind: 'skip' }
  const at = last.at + minIntervalMs
  return now >= at ? { kind: 'now' } : { kind: 'later', at }
}

export interface PresenceIO {
  write(p: PresenceInput): Promise<void>
  armDisconnect(): Promise<void>
  remove(): Promise<void>
  onConnected(cb: (connected: boolean) => void): () => void
}

export interface PresenceWriter {
  write(p: PresenceInput): void
  stop(): Promise<void>
}

/**
 * The throttle around a `PresenceIO`. Every publish waits for `onDisconnect` to be armed on the current connection,
 * so a dead app never leaves a node behind. After a drop the server has run `onDisconnect`, so the reconnect
 * re-arms and publishes the latest value at once, ignoring the throttle. A failed publish (often a write denied
 * until the owner's `/acl` mirror lists this member) is retried one interval after the attempt.
 */
export function createPresenceWriterWith(
  io: PresenceIO, opts: { minIntervalMs?: number; now?: () => number } = {},
): PresenceWriter {
  const minIntervalMs = opts.minIntervalMs ?? PRESENCE_MIN_INTERVAL_MS
  const now = opts.now ?? (() => Date.now())
  let last: { at: number; value: PresenceInput } | null = null   // the last value published (or being published)
  let latest: PresenceInput | null = null                          // the last value handed to `write`
  let timer: ReturnType<typeof setTimeout> | null = null
  let retryAt = 0                                                  // no publish before this, after a failed one
  let arming: Promise<void> | null = null                          // `onDisconnect` for the current connection
  let seq = 0                                                      // a publish is sent only if no newer one followed
  let connected = false
  let lostSinceWrite = false
  let stopped = false

  const cancelTimer = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  const arm = (): Promise<void> => {
    if (arming === null) {
      const attempt = io.armDisconnect()
      arming = attempt
      attempt.catch(() => {
        if (arming === attempt) arming = null
      })
    }
    return arming
  }

  const publish = (p: PresenceInput) => {
    cancelTimer()
    const at = now()
    last = { at, value: p }
    const mine = ++seq
    const value = { ...p, load: roundLoad(p.load) }
    arm()
      .then(() => (stopped || mine !== seq ? undefined : io.write(value)))
      .catch((e: unknown) => {
        console.warn('presence write failed', e)
        if (stopped || mine !== seq) return
        // The server may hold no value now, so the retry publishes even an unchanged one.
        last = null
        retryAt = at + minIntervalMs
        if (lostSinceWrite) return   // the reconnect publishes
        cancelTimer()
        consider()
      })
  }

  const consider = () => {
    if (latest === null) return
    const d = decidePresenceWrite(last, latest, now(), minIntervalMs)
    const at = d.kind === 'later' ? Math.max(d.at, retryAt) : retryAt
    if (d.kind === 'skip') cancelTimer()
    else if (at <= now()) publish(latest)
    else if (timer === null) {
      timer = setTimeout(() => {
        timer = null
        consider()
      }, at - now())
    }
  }

  // `.info/connected` starts with false (and true once connected) before or around the first write: only a false
  // after a true is a drop.
  const off = io.onConnected((isConnected) => {
    if (!isConnected) {
      if (connected) {
        arming = null
        if (seq > 0) {   // a publish was attempted
          lostSinceWrite = true
          cancelTimer()
        }
      }
      connected = false
      return
    }
    connected = true
    if (!lostSinceWrite) return
    lostSinceWrite = false
    if (latest !== null) publish(latest)
  })

  return {
    write(p) {
      if (stopped) return
      latest = p
      if (!lostSinceWrite) consider()   // while the connection is down, the reconnect publishes the latest value
    },
    async stop() {
      if (stopped) return
      stopped = true
      cancelTimer()
      off()
      // Not awaited: while RTDB is unreachable the remove waits for the server, and `onDisconnect` removes the node.
      io.remove().catch((e: unknown) => console.warn('presence remove failed', e))
    },
  }
}

/** Publishes this machine's presence in `loomId`; RTDB stays retained until `stop`. */
export function createPresenceWriter(
  loomId: string, machineId: string, uid: string, opts: { ctx?: DataContext; minIntervalMs?: number } = {},
): PresenceWriter {
  const ctx = opts.ctx ?? dataContext()
  const node = ref(ctx.rtdb, `presence/${loomId}/${machineId}`)
  const release = retainRealtime(ctx)
  const writer = createPresenceWriterWith({
    write: (p) => set(node, {
      uid, state: p.state, load: p.load, givenMemoryGB: p.givenMemoryGB, layers: p.layers, nodeAddr: p.nodeAddr,
      standby: p.standby === true ? true : null, lastSeen: serverTimestamp(),
    }),
    armDisconnect: () => onDisconnect(node).remove(),
    remove: () => remove(node),
    onConnected: (cb) => onValue(ref(ctx.rtdb, '.info/connected'), (snap) => cb(snap.val() === true)),
  }, { minIntervalMs: opts.minIntervalMs })
  return {
    write: writer.write,
    async stop() {
      try {
        await writer.stop()
      } finally {
        release()
      }
    },
  }
}

type PresenceNode = Omit<Presence, 'layers' | 'nodeAddr'> & { layers?: [number, number]; nodeAddr?: string }

/** RTDB drops null, so a missing `layers` or `nodeAddr` reads as null; `standby` is present only when true. */
const toPresence = (v: PresenceNode): Presence => ({
  uid: v.uid, state: v.state, load: v.load, givenMemoryGB: v.givenMemoryGB,
  layers: v.layers ? [v.layers[0], v.layers[1]] : null, nodeAddr: v.nodeAddr ?? null, lastSeen: v.lastSeen,
  ...(v.standby === true ? { standby: true } : {}),
})

export function subscribePresence(
  loomId: string, cb: (byMachine: Record<string, Presence>) => void, opts: SubOpts = {},
): Unsubscribe {
  const ctx = opts.ctx ?? dataContext()
  const release = retainRealtime(ctx)
  const off = onValue(ref(ctx.rtdb, `presence/${loomId}`), (snap) => {
    const nodes = (snap.val() ?? {}) as Record<string, PresenceNode>
    cb(Object.fromEntries(Object.entries(nodes).map(([machineId, v]) => [machineId, toPresence(v)])))
  }, opts.onError ?? console.warn)
  return () => {
    off()
    release()
  }
}

export function subscribeHead(loomId: string, cb: (h: Head | null) => void, opts: SubOpts = {}): Unsubscribe {
  const ctx = opts.ctx ?? dataContext()
  const release = retainRealtime(ctx)
  const off = onValue(ref(ctx.rtdb, `head/${loomId}`), (snap) => {
    const h = snap.val() as Head | null
    cb(h === null ? null : { machineId: h.machineId, uid: h.uid, since: h.since })
  }, opts.onError ?? console.warn)
  return () => {
    off()
    release()
  }
}

/**
 * Claims the lan head if it is empty or its holder has no presence; resolves whether this machine holds it.
 * This machine's own presence must exist (rules). The transaction's first attempt sees the local cache (null when
 * cold), so a claim over an online holder ends uncommitted after the server's retry; "mine" comes from the snapshot,
 * since a claim I already hold also aborts.
 */
export async function claimHead(loomId: string, machineId: string, uid: string, ctx: DataContext = dataContext()): Promise<boolean> {
  const release = retainRealtime(ctx)
  try {
    const online = new Set(Object.keys((await get(ref(ctx.rtdb, `presence/${loomId}`))).val() ?? {}))
    const headRef = ref(ctx.rtdb, `head/${loomId}`)
    const result = await runTransaction(headRef, (cur: Head | null) =>
      cur === null || !online.has(cur.machineId) ? { machineId, uid, since: serverTimestamp() } : undefined)
    const mine = (result.snapshot.val() as Head | null)?.machineId === machineId
    if (mine) await onDisconnect(headRef).remove()
    return mine
  } finally {
    release()
  }
}

/**
 * Clears the head only if `machineId` holds it. Proposing null for the cold-cache null (rather than aborting) makes
 * the server answer with the real head; over an absent head it is a no-op the rules allow.
 */
export async function releaseHead(loomId: string, machineId: string, ctx: DataContext = dataContext()): Promise<void> {
  const release = retainRealtime(ctx)
  try {
    const headRef = ref(ctx.rtdb, `head/${loomId}`)
    await runTransaction(headRef, (cur: Head | null) => (cur === null || cur.machineId === machineId ? null : undefined))
    await onDisconnect(headRef).cancel()
  } finally {
    release()
  }
}
