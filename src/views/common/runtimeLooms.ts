// What this machine gives each loom, and the full desired runtime state `runtime_sync` pushes to the core.
import type { CatalogueModel } from '../../catalogue/catalogue'
import { gte, minimumUsableGB, tenths } from '../../checks/memory'
import { isSplit } from '../../data/layout'
import type { Head, Loom, LoomDoc, Member, Minimums, ModelConfig, Presence, RuntimeLoom } from '../../data/types'

/**
 * The memory slider's range, in tenths of a GB: a copies loom needs the whole model, a split one (lan or internet) what
 * its minimums guarantee (at least 1 GB). `ok` is false when this machine can't give that much.
 */
export function memoryBounds(
  loom: Pick<LoomDoc, 'network' | 'layout'>, minimums: Minimums, model: Pick<CatalogueModel, 'memoryGB'>, usableGB: number,
): { min: number; max: number; ok: boolean } {
  const need = isSplit(loom) ? Math.max(1, minimumUsableGB(minimums)) : model.memoryGB
  const min = tenths(need)
  const max = tenths(usableGB)
  return { min, max, ok: gte(max, min) }
}

/** How much room to spare a machine needs before a new membership gives the whole model by default. A guard, not a measurement. */
export const WHOLE_MODEL_MARGIN = 1.1

/**
 * A new membership's config, 80% GPU, always on. Its memory: on a split internet loom the whole model when this machine
 * has room to spare, else the least the loom needs (or all this machine has).
 */
export function defaultConfig(
  loom: Pick<LoomDoc, 'network' | 'layout'>, minimums: Minimums, model: Pick<CatalogueModel, 'memoryGB'>, usableGB: number,
): Omit<ModelConfig, 'updatedAt'> {
  const { min, max, ok } = memoryBounds(loom, minimums, model, usableGB)
  const whole = ok && isSplit(loom) && loom.network === 'internet' && gte(max, tenths(model.memoryGB * WHOLE_MODEL_MARGIN))
  const memoryGB = whole ? Math.max(min, tenths(model.memoryGB)) : ok ? min : max
  return { memoryGB, gpuCapPct: 80, runWhen: 'always', paused: false }
}

/**
 * Open looms with a config, each with its peers (the other members' machines, online when they have presence, ready
 * when that presence isn't downloading or paused) and, for split looms (lan and split internet), the current head.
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
        ready: p !== undefined && p.state !== 'downloading' && p.state !== 'paused',
      }
    })
    const head = isSplit(loom) ? a.head[loom.id] ?? null : null
    return [{
      loomId: loom.id, network: loom.network, layout: loom.layout, modelId: loom.modelId, config, peers,
      head: head === null ? null : { machineId: head.machineId },
    }]
  })
}
