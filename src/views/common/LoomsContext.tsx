// This person's looms: memberships with their model, this machine's config and runtime state; their own pending
// requests; the requests waiting on looms they own; and the core's runtime status, downloads and model files.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { subscribeConfigs } from '../../data/configs'
import { getLoom, subscribeMyLooms } from '../../data/looms'
import { subscribeMyPendingRequests, subscribeOwnerPendingRequests } from '../../data/requests'
import type { JoinRequest, Loom, Member, ModelConfig, RuntimeStatus } from '../../data/types'
import { modelDelete, modelDiskUsage, onModelProgress, onRuntimeStatus, runtimeStatus, type ModelFile } from '../../ipc/commands'

export interface MyLoom { loom: Loom; role: 'owner' | 'member'; model: CatalogueModel | undefined; config: ModelConfig | null; member: Member | null; runtime: RuntimeStatus['looms'][number] | null }
export interface LoomsState {
  ready: boolean
  configsReady: boolean                                  // first subscribeConfigs snapshot for this machineId arrived
  mine: MyLoom[]                                         // owner first, then by name
  pending: { loom: Loom; request: JoinRequest }[]        // my pending requests on looms I'm not in
  requestsByLoom: Record<string, JoinRequest[]>          // pending requests on looms I own, grouped by loomId
  pendingTotal: number
  runtimeStatus: RuntimeStatus | null                    // the whole latest status (Plan 3 reads nodeAddr and usage from it)
  progress: Record<string, { bytes: number; total: number }>   // by modelId
  diskUsage: ModelFile[]
  roleIn(loomId: string): 'owner' | 'member' | null
  refreshDisk(): void                                    // reads model_disk_usage again
  deleteModel(modelId: string): Promise<void>            // model_delete; reloads diskUsage whatever the answer; on success forgets progress[modelId]; rejects with the IpcError
}

// oxlint-disable-next-line react/only-export-components
export const LoomsContext = createContext<LoomsState | null>(null)

type Membership = { loom: Loom; role: MyLoom['role']; member: Member }

const warn = (what: string) => (e: unknown) => console.warn(`${what} failed`, e)

const ownerFirstThenName = (a: MyLoom, b: MyLoom) =>
  a.role === b.role ? a.loom.name.localeCompare(b.loom.name) : a.role === 'owner' ? -1 : 1

/** Keyed by uid: a new user starts from empty state, and every listener of the last one is gone. */
export function LoomsProvider({ uid, machineId, children }: { uid: string; machineId: string | null; children: ReactNode }) {
  return <Looms key={uid} uid={uid} machineId={machineId}>{children}</Looms>
}

function Looms({ uid, machineId, children }: { uid: string; machineId: string | null; children: ReactNode }) {
  const [memberships, setMemberships] = useState<Membership[] | null>(null)
  const [myRequests, setMyRequests] = useState<JoinRequest[] | null>(null)
  const [requestedLooms, setRequestedLooms] = useState<Record<string, Loom | null>>({})
  const [ownerRequests, setOwnerRequests] = useState<JoinRequest[]>([])
  const [configs, setConfigs] = useState<{ machineId: string; byLoom: Record<string, ModelConfig> } | null>(null)
  const [status, setStatus] = useState<RuntimeStatus | null>(null)
  const [progress, setProgress] = useState<LoomsState['progress']>({})
  const [diskUsage, setDiskUsage] = useState<ModelFile[]>([])

  // No "still mounted" guard: a late setDiskUsage after unmount does nothing, and a ref would stay false after StrictMode's double mount.
  const loadDisk = useCallback(() => modelDiskUsage().then(setDiskUsage, warn('Reading the model files')), [])
  const refreshDisk = useCallback(() => { void loadDisk() }, [loadDisk])
  const deleteModel = useCallback(async (modelId: string) => {
    try {
      await modelDelete(modelId)
      setProgress(({ [modelId]: _gone, ...rest }) => rest)
    } finally {
      void loadDisk()
    }
  }, [loadDisk])

  useEffect(() => {
    const asked = new Set<string>()   // looms already fetched for my requests
    const stops = [
      subscribeMyLooms(uid, setMemberships),
      subscribeMyPendingRequests(uid, (requests) => {
        setMyRequests(requests)
        for (const { loomId } of requests) {
          if (asked.has(loomId)) continue
          asked.add(loomId)
          getLoom(loomId).then(
            (loom) => setRequestedLooms((cur) => ({ ...cur, [loomId]: loom })),
            (e: unknown) => {
              asked.delete(loomId)   // the next snapshot asks again
              warn('Loading a requested loom')(e)
            },
          )
        }
      }),
      subscribeOwnerPendingRequests(uid, setOwnerRequests),
    ]
    return () => {
      for (const stop of stops) stop()
    }
  }, [uid])

  useEffect(() => {
    if (machineId === null) return
    return subscribeConfigs(uid, machineId, (byLoom) => setConfigs({ machineId, byLoom }))
  }, [uid, machineId])

  useEffect(() => {
    let live = true   // events can still arrive until the async unlisten lands
    // An event that beat the first answer is newer: keep it.
    runtimeStatus().then((s) => {
      if (live) setStatus((cur) => cur ?? s)
    }, warn('Reading the runtime status'))
    void loadDisk()
    const complete = new Set<string>()   // models whose last progress reached its total
    const unlisten = [
      onRuntimeStatus((s) => {
        if (live) setStatus(s)
      }).catch(warn('Listening for runtime status')),
      onModelProgress(({ modelId, bytes, total }) => {
        if (!live) return
        setProgress((cur) => ({ ...cur, [modelId]: { bytes, total } }))
        if (total > 0 && bytes >= total) {
          if (!complete.has(modelId)) void loadDisk()
          complete.add(modelId)
        } else {
          complete.delete(modelId)
        }
      }).catch(warn('Listening for model progress')),
    ]
    return () => {
      live = false
      // A failed unlisten (the IPC already gone) leaves a listener that `live` keeps inert.
      for (const stop of unlisten) stop.then((fn) => fn?.()).catch(() => {})
    }
  }, [loadDisk])

  const configsReady = machineId !== null && configs?.machineId === machineId
  const byLoom = configsReady ? configs?.byLoom : undefined

  const mine = useMemo(
    () => (memberships ?? []).map(({ loom, role, member }): MyLoom => ({
      loom, role, model: modelById(loom.modelId), config: byLoom?.[loom.id] ?? null, member,
      runtime: status?.looms.find((r) => r.loomId === loom.id) ?? null,
    })).sort(ownerFirstThenName),
    [memberships, byLoom, status],
  )

  const requests = useMemo(() => {
    const byId = new Map(mine.map((m) => [m.loom.id, m]))
    // A closed loom hides its Requests tab, so its requests don't count; nor do those on a loom I no longer own.
    const requestsByLoom: Record<string, JoinRequest[]> = {}
    for (const request of ownerRequests) {
      const m = byId.get(request.loomId)
      if (m?.role !== 'owner' || m.loom.status !== 'open') continue
      ;(requestsByLoom[request.loomId] ??= []).push(request)
    }
    const pending = (myRequests ?? []).flatMap((request) => {
      const loom = requestedLooms[request.loomId]
      return loom?.status === 'open' && !byId.has(request.loomId) ? [{ loom, request }] : []
    })
    const pendingTotal = Object.values(requestsByLoom).reduce((n, list) => n + list.length, 0)
    const roleIn = (loomId: string) => byId.get(loomId)?.role ?? null
    return { requestsByLoom, pending, pendingTotal, roleIn }
  }, [mine, ownerRequests, myRequests, requestedLooms])

  const ready = memberships !== null && myRequests !== null
  const value = useMemo<LoomsState>(
    () => ({ ready, configsReady, mine, ...requests, runtimeStatus: status, progress, diskUsage, refreshDisk, deleteModel }),
    [ready, configsReady, mine, requests, status, progress, diskUsage, refreshDisk, deleteModel],
  )
  return <LoomsContext value={value}>{children}</LoomsContext>
}

// oxlint-disable-next-line react/only-export-components
export function useLooms(): LoomsState {
  const looms = useContext(LoomsContext)
  if (!looms) throw new Error('useLooms must be used inside LoomsProvider')
  return looms
}
