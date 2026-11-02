// The runtime's background hooks, run by `BackgroundSync`: this machine's presence and the head election of the split
// looms it holds, and the hourly usage docs.
import { useEffect, useMemo, useRef } from 'react'
import { isSplit } from '../data/layout'
import { claimHead, createPresenceWriter, releaseHead, type PresenceWriter } from '../data/presence'
import { writeUsage } from '../data/usage'
import { useSession } from '../shell/session'
import type { LoomFeeds } from '../views/common/background'
import { useLooms } from '../views/common/LoomsContext'
import { decideHead, formerIsBack, NEW_HEAD_MEMORY, observeHead, type HeadMemory } from './headElection'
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

type HeadInput = Omit<Parameters<typeof decideHead>[0], 'handedOver' | 'raisedPast' | 'formerBack' | 'failedHeads'>

/**
 * Elects the head of each split loom (lan, or split internet) this machine holds, from the presence and head feeds, on
 * every change; copies looms have no head. A claim
 * that must wait is decided again when the wait ends; a lost claim needs no retry, since the head feed fires. The core's
 * heartbeat renews the status every 10 s while a loom serves, so a former head's 2 minutes end without a timer here.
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
    for (const { loom, config, model } of mine) {
      if (!isSplit(loom) || !feeds.held.looms.has(loom.id)) continue
      const head = feeds.head[loom.id]
      const presence = feeds.presence[loom.id]
      if (head === undefined || presence === undefined) continue
      const status = runtimeStatus?.looms.find((r) => r.loomId === loom.id)
      out.set(loom.id, {
        loom, machineId, myState: status?.state ?? null, myLoad: status?.load ?? 0, myGivenGB: config?.memoryGB ?? 0,
        modelMemoryGB: model?.memoryGB ?? null, head, presence,
      })
    }
    return out
  }, [mine, runtimeStatus, feeds.held, feeds.head, feeds.presence, machineId])

  const latest = useRef(inputs)
  useEffect(() => {
    latest.current = inputs
  }, [inputs])

  const state = useRef<{ timers: Map<string, ReturnType<typeof setTimeout>>; busy: Set<string>; memory: Map<string, HeadMemory> } | null>(null)
  useEffect(() => {
    const s = { timers: new Map<string, ReturnType<typeof setTimeout>>(), busy: new Set<string>(), memory: new Map<string, HeadMemory>() }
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
    const release = (loomId: string) => run(loomId, () => releaseHead(loomId, machineId), 'Releasing the head')
    const cancel = (loomId: string) => {
      clearTimeout(s.timers.get(loomId))
      s.timers.delete(loomId)
    }
    const decide = (loomId: string, input: HeadInput) => {
      const at = Date.now()
      const mem = observeHead(s.memory.get(loomId) ?? NEW_HEAD_MEMORY, input, at)
      s.memory.set(loomId, mem)
      return decideHead({ ...input, handedOver: mem.handedOver, raisedPast: mem.raised, formerBack: formerIsBack(mem, at), failedHeads: mem.failed })
    }
    for (const loomId of s.timers.keys()) if (!inputs.has(loomId)) cancel(loomId)
    for (const loomId of s.memory.keys()) if (!inputs.has(loomId)) s.memory.delete(loomId)
    for (const [loomId, input] of inputs) {
      const action = decide(loomId, input)
      if (action.kind === 'claim-after') {
        if (s.timers.has(loomId)) continue   // already waiting: new snapshots don't restart the wait
        s.timers.set(loomId, setTimeout(() => {
          s.timers.delete(loomId)
          const now = latest.current.get(loomId)
          const again = now === undefined ? null : decide(loomId, now).kind
          if (again === 'claim' || again === 'claim-after') claim(loomId)
        }, action.ms))
        continue
      }
      cancel(loomId)
      if (action.kind === 'claim') claim(loomId)
      else if (action.kind === 'release') release(loomId)
      else if (action.kind === 'hand-over' && !s.busy.has(loomId)) {
        // Stored only when the release runs: a skipped one isn't done.
        s.memory.set(loomId, { ...(s.memory.get(loomId) ?? NEW_HEAD_MEMORY), handedOver: true })
        release(loomId)
      }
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
