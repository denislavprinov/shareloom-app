// The runtime's background hooks, run by `BackgroundSync`: this machine's presence and the head election of the split
// looms it holds, the hourly usage docs, and deleting a model after a confirmed leave.
import { useEffect, useMemo, useRef } from 'react'
import { isSplit } from '../data/layout'
import { claimHead, createPresenceWriter, releaseHead, type PresenceWriter } from '../data/presence'
import type { RuntimeStatus } from '../data/types'
import { writeUsage } from '../data/usage'
import { modelDelete } from '../ipc/commands'
import { useSession } from '../shell/session'
import type { LoomFeeds } from '../views/common/background'
import { useLooms, type MyLoom } from '../views/common/LoomsContext'
import { decideHead } from './headElection'
import { confirmLeft, modelsToDelete } from './modelCleanup'
import { presenceFromStatus } from './presenceFromStatus'
import { startUsageWriter } from './usageWriter'

const warn = (what: string) => (e: unknown) => console.warn(`${what} failed`, e)

/**
 * One presence writer per loom this machine holds, fed every runtime status; the writer throttles and arms
 * `onDisconnect`. A writer stops (and removes its node) when its loom is no longer held here.
 */
export function usePresenceSync({ held }: LoomFeeds): void {
  const { user, identity } = useSession()
  const { mine, runtimeStatus } = useLooms()
  const uid = user.uid
  const machineId = identity?.machineId ?? null
  const writers = useRef<Map<string, PresenceWriter> | null>(null)

  // One set of writers per person and machine; the effect below adds and stops writers in it.
  useEffect(() => {
    if (machineId === null) return
    const map = new Map<string, PresenceWriter>()
    writers.current = map
    return () => {
      writers.current = null
      for (const w of map.values()) w.stop().catch(warn('Stopping presence'))
    }
  }, [uid, machineId])

  useEffect(() => {
    const map = writers.current
    if (map === null || machineId === null) return
    for (const [loomId, w] of map) {
      if (held.looms.has(loomId)) continue
      map.delete(loomId)
      w.stop().catch(warn('Stopping presence'))
    }
    for (const loomId of held.looms) {
      if (!map.has(loomId)) map.set(loomId, createPresenceWriter(loomId, machineId, uid))
    }
    if (runtimeStatus === null) return
    for (const { loom, config } of mine) {
      const w = map.get(loom.id)
      const s = runtimeStatus.looms.find((r) => r.loomId === loom.id)
      if (!w || !s || config === null) continue
      w.write(presenceFromStatus(s, loom, config, runtimeStatus.nodeAddr))
    }
  }, [held, mine, runtimeStatus, uid, machineId])
}

type HeadInput = Parameters<typeof decideHead>[0]

/**
 * Elects the head of each split loom (lan, or split internet) this machine holds, from the presence and head feeds, on
 * every change; copies looms have no head. A claim
 * that must wait 3 s is decided again when the wait ends; a lost claim needs no retry, since the head feed fires.
 */
export function useHeadElection(feeds: LoomFeeds): void {
  const { user, identity } = useSession()
  const { mine, runtimeStatus } = useLooms()
  const uid = user.uid
  const machineId = identity?.machineId ?? null

  // Only looms whose head and presence snapshots are both in.
  const inputs = useMemo(() => {
    const out = new Map<string, HeadInput>()
    if (machineId === null) return out
    for (const { loom, config } of mine) {
      if (!isSplit(loom) || !feeds.held.looms.has(loom.id)) continue
      const head = feeds.head[loom.id]
      const presence = feeds.presence[loom.id]
      if (head === undefined || presence === undefined) continue
      const myState = runtimeStatus?.looms.find((r) => r.loomId === loom.id)?.state ?? null
      out.set(loom.id, { loom, machineId, myState, myGivenGB: config?.memoryGB ?? 0, head, presence })
    }
    return out
  }, [mine, runtimeStatus, feeds.held, feeds.head, feeds.presence, machineId])

  const latest = useRef(inputs)
  useEffect(() => {
    latest.current = inputs
  }, [inputs])

  const state = useRef<{ timers: Map<string, ReturnType<typeof setTimeout>>; busy: Set<string> } | null>(null)
  useEffect(() => {
    const s = { timers: new Map<string, ReturnType<typeof setTimeout>>(), busy: new Set<string>() }
    state.current = s
    return () => {
      state.current = null
      for (const t of s.timers.values()) clearTimeout(t)
    }
  }, [])

  useEffect(() => {
    const s = state.current
    if (s === null || machineId === null) return
    // One claim or release in flight per loom; the feeds fire when it lands.
    const run = (loomId: string, op: () => Promise<unknown>, what: string) => {
      if (s.busy.has(loomId)) return
      s.busy.add(loomId)
      op().catch(warn(what)).finally(() => s.busy.delete(loomId))
    }
    const claim = (loomId: string) => run(loomId, () => claimHead(loomId, machineId, uid), 'Claiming the head')
    const cancel = (loomId: string) => {
      clearTimeout(s.timers.get(loomId))
      s.timers.delete(loomId)
    }
    for (const loomId of s.timers.keys()) if (!inputs.has(loomId)) cancel(loomId)
    for (const [loomId, input] of inputs) {
      const action = decideHead(input)
      if (action.kind === 'claim-after') {
        if (s.timers.has(loomId)) continue   // already waiting: new snapshots don't restart the wait
        s.timers.set(loomId, setTimeout(() => {
          s.timers.delete(loomId)
          const now = latest.current.get(loomId)
          const again = now === undefined ? null : decideHead(now).kind
          if (again === 'claim' || again === 'claim-after') claim(loomId)
        }, action.ms))
        continue
      }
      cancel(loomId)
      if (action.kind === 'claim') claim(loomId)
      else if (action.kind === 'release') run(loomId, () => releaseHead(loomId, machineId), 'Releasing the head')
    }
  }, [inputs, uid, machineId])
}

/** Writes the core's usage counters at each UTC hour and at 23:59:30 UTC. The status lists only synced looms. */
export function useUsageWriter(): void {
  const { user } = useSession()
  const { runtimeStatus } = useLooms()
  const uid = user.uid
  const latest = useRef(runtimeStatus)
  useEffect(() => {
    latest.current = runtimeStatus
  }, [runtimeStatus])

  useEffect(() => startUsageWriter({ uid, getStatus: () => latest.current, write: writeUsage }), [uid])
}

/** A confirmed leave's model, waiting until the core runs none of the looms left that used it. */
type PendingDelete = { loomIds: Set<string>; tries: number; inFlight: boolean }

/** `model_delete` tries per model; a refusal (`model/in-use`) tries again this much later, or on the next status. */
const DELETE_TRIES = 5
const DELETE_RETRY_MS = 1000

/**
 * Deletes each pending model once no loom of mine uses it (a rejoin drops it) and the latest runtime status lists
 * none of the looms left. The core still refuses (`model/in-use`) until the debounced `runtime_sync` without the loom
 * lands, so a refusal stays pending.
 */
function flushDeletes(
  pending: Map<string, PendingDelete>,
  current: () => { mine: MyLoom[]; runtimeStatus: RuntimeStatus | null },
): void {
  const { mine, runtimeStatus } = current()
  const used = new Set(mine.map(({ loom }) => loom.modelId))
  const running = new Set(runtimeStatus?.looms.map((l) => l.loomId) ?? [])
  for (const [modelId, entry] of pending) {
    if (entry.inFlight) continue
    if (used.has(modelId)) {
      pending.delete(modelId)
      continue
    }
    if ([...entry.loomIds].some((id) => running.has(id))) continue
    entry.inFlight = true
    entry.tries += 1
    modelDelete(modelId).then(
      () => {
        pending.delete(modelId)
      },
      (e: unknown) => {
        entry.inFlight = false
        const inUse = (e as { code?: unknown } | null)?.code === 'model/in-use'
        if (!inUse) warn('Deleting a model')(e)
        if (!inUse || entry.tries >= DELETE_TRIES) {
          pending.delete(modelId)
          return
        }
        setTimeout(() => flushDeletes(pending, current), DELETE_RETRY_MS)
      },
    )
  }
}

/**
 * When a loom leaves my looms and the server confirms I'm no longer a member, deletes its model unless another of
 * my looms uses it, once the core has dropped the loom (see `flushDeletes`).
 */
export function useModelCleanup(): void {
  const { user } = useSession()
  const { ready, mine, runtimeStatus } = useLooms()
  const uid = user.uid
  const latest = useRef({ uid, mine, runtimeStatus })
  const seen = useRef<{ uid: string; models: Map<string, string> } | null>(null)   // loomId → modelId, last ready snapshot
  const pending = useRef<{ uid: string; models: Map<string, PendingDelete> } | null>(null)   // modelId → its delete
  useEffect(() => {
    latest.current = { uid, mine, runtimeStatus }
  }, [uid, mine, runtimeStatus])

  // A new status may be the core having dropped a left loom.
  useEffect(() => {
    const deletes = pending.current
    if (deletes?.uid === uid) flushDeletes(deletes.models, () => latest.current)
  }, [runtimeStatus, uid])

  useEffect(() => {
    if (!ready) return
    const models = new Map(mine.map(({ loom }) => [loom.id, loom.modelId]))
    const before = seen.current?.uid === uid ? seen.current.models : null
    seen.current = { uid, models }
    if (before === null) return
    for (const [loomId, modelId] of before) {
      if (models.has(loomId)) continue
      confirmLeft(loomId, uid).then((left) => {
        if (!left || latest.current.uid !== uid) return
        const remaining = latest.current.mine.map(({ loom }) => ({ modelId: loom.modelId }))
        if (pending.current?.uid !== uid) pending.current = { uid, models: new Map() }
        const deletes = pending.current.models
        for (const id of modelsToDelete([{ loomId, modelId }], remaining)) {
          const entry = deletes.get(id) ?? { loomIds: new Set<string>(), tries: 0, inFlight: false }
          entry.loomIds.add(loomId)
          deletes.set(id, entry)
        }
        flushDeletes(deletes, () => latest.current)
      }, warn('Confirming a leave'))
    }
  }, [ready, mine, uid])
}
