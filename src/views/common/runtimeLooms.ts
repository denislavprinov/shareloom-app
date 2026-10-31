// What this machine gives each loom, and the full desired runtime state `runtime_sync` pushes to the core.
import type { CatalogueModel } from '../../catalogue/catalogue'
import { gte, minimumUsableGB, tenths } from '../../checks/memory'
import type { Head, Loom, Member, Minimums, ModelConfig, NetworkMode, Presence, RuntimeLoom } from '../../data/types'

/**
 * The memory slider's range, in tenths of a GB: an internet loom needs the whole model, a lan loom what its minimums
 * guarantee (at least 1 GB). `ok` is false when this machine can't give that much.
 */
export function memoryBounds(
  network: NetworkMode, minimums: Minimums, model: Pick<CatalogueModel, 'memoryGB'>, usableGB: number,
): { min: number; max: number; ok: boolean } {
  const need = network === 'internet' ? model.memoryGB : Math.max(1, minimumUsableGB(minimums))
  const min = tenths(need)
  const max = tenths(usableGB)
  return { min, max, ok: gte(max, min) }
}

/** A new membership's config: the least the loom needs (or all this machine has), 80% GPU, always on. */
export function defaultConfig(
  network: NetworkMode, minimums: Minimums, model: Pick<CatalogueModel, 'memoryGB'>, usableGB: number,
): Omit<ModelConfig, 'updatedAt'> {
  const { min, max, ok } = memoryBounds(network, minimums, model, usableGB)
  return { memoryGB: ok ? min : max, gpuCapPct: 80, runWhen: 'always', paused: false }
}

/**
 * Open looms with a config, each with its peers (the other members' machines, online when they have presence) and,
 * for lan looms, the current head.
 */
export function buildRuntimeLooms(a: {
  machineId: string
  mine: { loom: Loom; config: ModelConfig | null }[]
  members: Record<string, Member[]>; presence: Record<string, Record<string, Presence>>; head: Record<string, Head | null>
}): RuntimeLoom[] {
  return a.mine.flatMap(({ loom, config }): RuntimeLoom[] => {
    if (loom.status !== 'open' || config === null) return []
    const present = a.presence[loom.id] ?? {}
    const peers = (a.members[loom.id] ?? []).filter((m) => m.machineId !== a.machineId).map((m) => {
      const p = present[m.machineId]
      return {
        uid: m.uid, machineId: m.machineId, nodeId: m.nodeId,
        nodeAddr: p?.nodeAddr ?? null, givenMemoryGB: p?.givenMemoryGB ?? null, online: p !== undefined,
      }
    })
    const head = loom.network === 'lan' ? a.head[loom.id] ?? null : null
    return [{
      loomId: loom.id, network: loom.network, modelId: loom.modelId, config, peers,
      head: head === null ? null : { machineId: head.machineId },
    }]
  })
}
