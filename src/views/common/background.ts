// Work that runs while signed in, whatever the view: the LAN beacon for the lan looms this machine holds, the full
// desired runtime state for the core, a config for each new membership here, the one-time stamp of a member doc from
// before amounts, and stale member node IDs; then the runtime's presence, split-loom head election and hourly usage
// (src/runtime/hooks.ts), and the `/acl` repair of the looms I own.
import type { Unsubscribe } from 'firebase/firestore'
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { aclDrifted, repairAcl, subscribeAcl, type AclEntry } from '../../data/acl'
import { saveConfig } from '../../data/configs'
import { isSplit } from '../../data/layout'
import { stampGiven } from '../../data/looms'
import { subscribeMembers, updateMyMember } from '../../data/members'
import { subscribeHead, subscribePresence } from '../../data/presence'
import type { Head, Member, Presence, RuntimeLoom } from '../../data/types'
import { lanAnnounce, runtimeSync, type AnnouncedLoom } from '../../ipc/commands'
import { createAclRepairer, type AclRepairer } from '../../runtime/aclRepair'
import { useHeadElection, usePresenceSync, useUsageWriter } from '../../runtime/hooks'
import { useSession } from '../../shell/session'
import { isUpdating, onUpdatingChange } from '../../update/updater'
import { useLooms } from './LoomsContext'
import { useMachine } from './MachineContext'
import { buildRuntimeLooms, legacyAmounts } from './runtimeLooms'

export const RESUBSCRIBE_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const
const SYNC_DEBOUNCE_MS = 500
// A runtime status renews `mine` every 10 s while a loom serves, and a stamp the rules refuse stays refused, so a retry waits.
const STAMP_RETRY_MS = 60_000

const warn = (what: string) => (e: unknown) => console.warn(`${what} failed`, e)

/** Re-subscribes after a listener error (a refused read is cancelled for good), backing off to every 30 s. */
export function resubscribing(
  subscribe: (onError: (e: unknown) => void) => Unsubscribe,
  delaysMs: readonly number[] = RESUBSCRIBE_DELAYS_MS,
): Unsubscribe {
  let off: Unsubscribe | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let stopped = false
  const start = () => {
    let failed = false
    const unsub = subscribe((e) => {
      if (stopped || failed) return
      failed = true
      console.warn(e)
      unsub()              // releases this attempt's retainRealtime; runs async, after `unsub` is assigned
      off = undefined
      timer = setTimeout(start, delaysMs[Math.min(failures++, delaysMs.length - 1)])
    })
    off = unsub
  }
  start()
  return () => {
    stopped = true
    clearTimeout(timer)
    off?.()
  }
}

/**
 * The open looms I'm in that this machine holds. One machine per member per loom: my member doc names the machine,
 * and a membership held from another of my machines is never announced, served or configured here. A loom whose
 * members haven't arrived yet isn't held; `complete` turns true once every open loom's members are in.
 */
export interface HeldHere { looms: ReadonlySet<string>; complete: boolean }

export interface LoomFeeds {
  members: Record<string, Member[]>
  presence: Record<string, Record<string, Presence>>
  head: Record<string, Head | null>
  held: HeldHere
}

/**
 * Listens to the members, presence and (split looms: lan and split internet) head of every open loom I'm in, and
 * works out which this machine holds.
 */
function useLoomFeeds(): LoomFeeds {
  const { user, identity } = useSession()
  const { mine } = useLooms()
  const uid = user.uid
  const machineId = identity?.machineId ?? null
  const [members, setMembers] = useState<Record<string, Member[]>>({})
  const [presence, setPresence] = useState<Record<string, Record<string, Presence>>>({})
  const [head, setHead] = useState<Record<string, Head | null>>({})
  const listening = useRef<Map<string, Unsubscribe> | null>(null)

  const open = mine.filter(({ loom }) => loom.status === 'open')
    .map(({ loom }) => `${loom.id} ${isSplit(loom) ? 'head' : 'nohead'}`).join('\n')

  // One set of listeners per mount; the effect below adds and drops looms in it.
  useEffect(() => {
    const subs = new Map<string, Unsubscribe>()
    listening.current = subs
    return () => {
      listening.current = null
      for (const off of subs.values()) off()
    }
  }, [])

  useEffect(() => {
    const subs = listening.current
    if (!subs) return
    const wanted = new Map(open ? open.split('\n').map((line) => line.split(' ') as [string, 'head' | 'nohead']) : [])
    const dropped = [...subs.keys()].filter((loomId) => !wanted.has(loomId))
    for (const loomId of dropped) {
      subs.get(loomId)?.()
      subs.delete(loomId)
    }
    if (dropped.length > 0) {
      const prune = <T>(cur: Record<string, T>) => Object.fromEntries(Object.entries(cur).filter(([loomId]) => wanted.has(loomId)))
      setMembers(prune)
      setPresence(prune)
      setHead(prune)
    }
    for (const [loomId, withHead] of wanted) {
      if (subs.has(loomId)) continue
      const put = <T>(set: Dispatch<SetStateAction<Record<string, T>>>) => (value: T) => set((cur) => ({ ...cur, [loomId]: value }))
      const offs = [
        resubscribing((onError) => subscribeMembers(loomId, put(setMembers), { onError })),
        resubscribing((onError) => subscribePresence(loomId, put(setPresence), { onError })),
      ]
      if (withHead === 'head') offs.push(resubscribing((onError) => subscribeHead(loomId, put(setHead), { onError })))
      subs.set(loomId, () => {
        for (const off of offs) off()
      })
    }
  }, [open])

  const held = useMemo((): HeldHere => {
    const loomIds = open ? open.split('\n').map((line) => line.split(' ')[0]) : []
    if (machineId === null) return { looms: new Set(), complete: false }
    return {
      looms: new Set(loomIds.filter((loomId) => members[loomId]?.some((m) => m.uid === uid && m.machineId === machineId))),
      complete: loomIds.every((loomId) => members[loomId] !== undefined),
    }
  }, [open, members, uid, machineId])

  return { members, presence, head, held }
}

/** Announces the open lan looms this machine holds when they or the network change; stops the beacon on unmount. */
export function useLanAnnounce(held: HeldHere): void {
  const { ready, mine } = useLooms()
  const networkId = useMachine().probe?.networkId
  const announced = useMemo(() => JSON.stringify(mine
    .filter(({ loom }) => held.looms.has(loom.id) && loom.network === 'lan')
    .map(({ loom }): AnnouncedLoom => ({ loomId: loom.id, public: loom.visibility === 'public', name: loom.name, modelId: loom.modelId }))),
  [mine, held])

  useEffect(() => {
    if (!ready || !held.complete) return
    lanAnnounce(JSON.parse(announced) as AnnouncedLoom[]).catch(warn('Announcing looms on the LAN'))
  }, [ready, held.complete, announced, networkId])

  useEffect(() => () => {
    lanAnnounce([]).catch(warn('Stopping the LAN beacon'))
  }, [])
}

// The last state pushed with runtime_sync, as compared (see `comparable`); null when the next state must be pushed.
let lastPushed: string | null = null

/** Makes the next state push even if it equals the last one, for a caller that changed the core's state itself. */
export function forgetLastRuntimeSync(): void {
  lastPushed = null
}

// Bumped by `stopRuntime`: a `useRuntimeSync` mounted before it never pushes again.
let session = 0

/**
 * On sign-out: the core stops everything it runs for the account that signed out (its llama.cpp processes, the
 * peers it admits, the looms the local endpoint lists), and a push that account's sync still had pending is dropped.
 * The next sign-in pushes its whole state again.
 */
export function stopRuntime(): Promise<void> {
  session += 1
  lastPushed = null
  return runtimeSync([])
}

/** `config.updatedAt` turns from the local estimate into the server's time after a save; the core ignores it. */
const comparable = (looms: RuntimeLoom[]) => JSON.stringify(looms, (key, value: unknown) => (key === 'updatedAt' ? undefined : value))

/**
 * Pushes the full desired state of the looms this machine holds with `runtime_sync`, debounced, whenever it changes,
 * once every open loom's members are in. Also brings my member doc's nodeId up to date on this machine.
 */
export function useRuntimeSync({ members, presence, head, held }: LoomFeeds): void {
  const { user, identity } = useSession()
  const { ready, configsReady, mine } = useLooms()
  const uid = user.uid
  const machineId = identity?.machineId ?? null
  const nodeId = identity?.nodeId ?? null
  const nodeIdsSent = useRef(new Set<string>())   // `${loomId} ${nodeId}` written or in flight

  // A replaced node.key changes the nodeId: my member doc on this machine follows it. One machine per member per
  // loom, so a membership held from another machine is left alone.
  useEffect(() => {
    if (machineId === null || nodeId === null) return
    for (const [loomId, list] of Object.entries(members)) {
      const me = list.find((m) => m.uid === uid)
      if (!me || me.machineId !== machineId || me.nodeId === nodeId) continue
      const sent = `${loomId} ${nodeId}`
      if (nodeIdsSent.current.has(sent)) continue
      nodeIdsSent.current.add(sent)
      updateMyMember(loomId, uid, { nodeId }).catch((e: unknown) => {
        warn('Updating my node ID')(e)
        nodeIdsSent.current.delete(sent)   // the next members snapshot tries again
      })
    }
  }, [members, uid, machineId, nodeId])

  const looms = useMemo(() => (
    machineId !== null && ready && configsReady && held.complete
      ? buildRuntimeLooms({ machineId, mine: mine.filter((m) => m.model !== undefined && held.looms.has(m.loom.id)), members, presence, head })
      : null
  ), [machineId, ready, configsReady, held, mine, members, presence, head])
  const json = useMemo(() => (looms === null ? null : comparable(looms)), [looms])
  const mountedIn = useRef(session)
  const latest = useRef(looms)
  useEffect(() => {
    latest.current = looms
  }, [looms])
  // Bumped when an update's stop ends without an install: the core then runs nothing, so the same state goes again.
  const [resumed, setResumed] = useState(0)
  useEffect(() => onUpdatingChange((updating) => {
    if (updating) return
    lastPushed = null
    setResumed((n) => n + 1)
  }), [])

  // Keyed on the JSON, not the object: runtime status events renew `mine` without changing what gets pushed, and
  // must not keep restarting the debounce. The timer pushes the latest `looms`, which has this JSON.
  useEffect(() => {
    if (json === null) return
    const timer = setTimeout(() => {
      const looms = latest.current
      if (looms === null || isUpdating() || json === lastPushed || mountedIn.current !== session) return
      lastPushed = json
      runtimeSync(looms).catch((e: unknown) => {
        warn('Syncing the runtime')(e)
        if (lastPushed === json) lastPushed = null   // the next change retries
      })
    }, SYNC_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [json, resumed])
}

/**
 * What a write to one membership is guarded on. A leave and rejoin in one app run is a new membership of the same loom:
 * keyed on the loom alone, it would skip the write and the old membership's `paused` would come back.
 */
const membershipKey = (loomId: string, member: Member | null) => `${loomId} ${member?.joinedAt.toMillis() ?? ''}`

/**
 * Gives each loom this machine holds a config from my member doc, once, as soon as the configs, the probe and its members
 * are in: when it has none, or when the one it has is older than my joining. Config docs outlive a membership, so a
 * person who rejoins would otherwise get the old membership's `paused` and `runWhen`. A member doc from before amounts
 * seeds what its stamp will be; under 1 GB there's nothing to seed.
 */
export function useDefaultConfigs(held: HeldHere): void {
  const { user, identity } = useSession()
  const { configsReady, mine } = useLooms()
  const usableGB = useMachine().probe?.usableModelMemoryGB ?? null
  const uid = user.uid
  const machineId = identity?.machineId ?? null
  const written = useRef(new Set<string>())   // membership keys written or in flight

  useEffect(() => {
    if (!configsReady || machineId === null || usableGB === null) return
    for (const { loom, model, config, member } of mine) {
      const current = config !== null && (member === null || config.updatedAt.toMillis() >= member.joinedAt.toMillis())
      const key = membershipKey(loom.id, member)
      if (current || member === null || model === undefined || !held.looms.has(loom.id) || written.current.has(key)) continue
      const legacy = legacyAmounts({ loom, model, member, config, usableGB })
      const amounts = member.givenMemoryGB !== undefined && member.computePct !== undefined
        ? { memoryGB: member.givenMemoryGB, gpuCapPct: member.computePct }
        : legacy && { memoryGB: legacy.memoryGB, gpuCapPct: legacy.computePct }
      if (amounts === null) continue
      written.current.add(key)
      saveConfig(uid, machineId, loom.id, { ...amounts, runWhen: 'always', paused: false }).catch((e: unknown) => {
        warn('Saving a default config')(e)
        written.current.delete(key)   // the next snapshot tries again
      })
    }
  }, [configsReady, mine, held, uid, machineId, usableGB])
}

/**
 * Stamps my member doc from before amounts, once, on the machine it names. It waits for the configs, the identity and the
 * probe: `config` is null until the configs arrive, and an amount worked out without one is written for good.
 */
export function useStampGiven(held: HeldHere): void {
  const { user, identity } = useSession()
  const { configsReady, mine } = useLooms()
  const usableGB = useMachine().probe?.usableModelMemoryGB ?? null
  const uid = user.uid
  const machineId = identity?.machineId ?? null
  const written = useRef(new Set<string>())   // membership keys written or in flight

  useEffect(() => {
    if (!configsReady || machineId === null || usableGB === null) return
    for (const { loom, model, config, member } of mine) {
      if (member === null || member.givenMemoryGB !== undefined || member.machineId !== machineId) continue
      const key = membershipKey(loom.id, member)
      if (model === undefined || !held.looms.has(loom.id) || written.current.has(key)) continue
      const amounts = legacyAmounts({ loom, model, member, config, usableGB })
      if (amounts === null) continue
      written.current.add(key)
      stampGiven(loom.id, uid, amounts).catch((e: unknown) => {
        warn('Stamping my amounts')(e)
        setTimeout(() => written.current.delete(key), STAMP_RETRY_MS)
      })
    }
  }, [configsReady, mine, held, uid, machineId, usableGB])
}

/**
 * Watches `/acl` of the open looms I own against their members and repairs drift while the app runs. Without this entry
 * no member can read or write the loom's presence, so nobody can claim its head and the loom can't start.
 */
export function useAclRepair({ members }: Pick<LoomFeeds, 'members'>): void {
  const { user } = useSession()
  const { mine } = useLooms()
  const uid = user.uid
  const owned = mine.filter(({ loom, role }) => role === 'owner' && loom.status === 'open').map(({ loom }) => loom.id).join(' ')
  const [acl, setAcl] = useState<Record<string, AclEntry | null>>({})
  const repairer = useRef<AclRepairer | null>(null)

  useEffect(() => {
    if (!owned) return
    const offs = owned.split(' ').map((loomId) => resubscribing((onError) => subscribeAcl(loomId, (entry) => {
      setAcl((cur) => ({ ...cur, [loomId]: entry }))
    }, { onError })))
    return () => {
      for (const off of offs) off()
    }
  }, [owned])

  useEffect(() => {
    const r = createAclRepairer({ repair: (loomId) => repairAcl(loomId, uid) })
    repairer.current = r
    return () => {
      repairer.current = null
      r.stop()
    }
  }, [uid])

  const drifted = useMemo(() => new Set(owned ? owned.split(' ').filter((loomId) => {
    const entry = acl[loomId]
    const list = members[loomId]
    return entry !== undefined && list !== undefined && aclDrifted(entry, uid, list.map((m) => m.uid))
  }) : []), [owned, acl, members, uid])

  useEffect(() => {
    repairer.current?.update(drifted)
  }, [drifted, uid])
}

/** The background hooks; mounted once inside the signed-in providers. */
export function BackgroundSync(): null {
  const feeds = useLoomFeeds()
  useLanAnnounce(feeds.held)
  useRuntimeSync(feeds)
  useDefaultConfigs(feeds.held)
  useStampGiven(feeds.held)
  usePresenceSync(feeds)
  useHeadElection(feeds)
  useUsageWriter()
  useAclRepair(feeds)
  return null
}
