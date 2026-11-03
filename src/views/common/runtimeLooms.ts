// What this machine gives each loom, and the full desired runtime state `runtime_sync` pushes to the core.
import type { CatalogueModel } from '../../catalogue/catalogue'
import { usedGB } from '../../checks/give'
import { tenths } from '../../checks/memory'
import { isSplit } from '../../data/layout'
import type { Head, Loom, LoomDoc, Member, ModelConfig, Presence, RuntimeLoom } from '../../data/types'
import type { MyLoom } from './LoomsContext'
import { isReady } from './loomState'

/** What the core runs on: the member's approved amounts, or the config for a member from before amounts. */
export function approvedAmounts(member: Member | null, config: ModelConfig): { memoryGB: number; gpuCapPct: number } {
  return { memoryGB: member?.givenMemoryGB ?? config.memoryGB, gpuCapPct: member?.computePct ?? config.gpuCapPct }
}

/**
 * What a member doc from before amounts gets stamped with, once. Copies: the whole model, which is all the rule takes.
 * Split: the config's amount (no config: the model's memory) from 1 GB up to the lower of today's usable and the member
 * doc's, the figure the rule checks. Null under 1 GB: nothing to stamp.
 */
export function legacyAmounts(a: {
  loom: Pick<LoomDoc, 'network' | 'layout'>; model: Pick<CatalogueModel, 'memoryGB'>; member: Pick<Member, 'machine'>
  config: Pick<ModelConfig, 'memoryGB' | 'gpuCapPct'> | null; usableGB: number
}): { memoryGB: number; computePct: number } | null {
  const memoryGB = isSplit(a.loom)
    ? Math.min(Math.max(1, tenths(a.config?.memoryGB ?? a.model.memoryGB)), a.usableGB, a.member.machine.usableModelMemoryGB)
    : a.model.memoryGB
  return memoryGB < 1 ? null : { memoryGB, computePct: a.config?.gpuCapPct ?? 80 }
}

/** The memory this machine gives its running looms; a membership held from another of my machines isn't here. */
export function usedHereGB(mine: MyLoom[], machineId: string): number {
  return usedGB(mine.filter((m) => m.member?.machineId === machineId).map((m) => ({
    paused: m.config?.paused ?? false, closed: m.loom.status !== 'open', gb: m.member?.givenMemoryGB ?? m.config?.memoryGB ?? null,
  })))
}

/**
 * Open looms with a config, each with its peers (the other members' machines, online when they have presence, ready
 * when that presence isn't downloading or paused) and, for split looms (lan and split internet), the current head.
 */
export function buildRuntimeLooms(a: {
  machineId: string
  mine: { loom: Loom; config: ModelConfig | null; member: Member | null }[]
  members: Record<string, Member[]>; presence: Record<string, Record<string, Presence>>; head: Record<string, Head | null>
}): RuntimeLoom[] {
  return a.mine.flatMap(({ loom, config, member }): RuntimeLoom[] => {
    if (loom.status !== 'open' || config === null) return []
    const present = a.presence[loom.id] ?? {}
    const peers = (a.members[loom.id] ?? []).filter((m) => m.machineId !== a.machineId).map((m) => {
      const p = present[m.machineId]
      return {
        uid: m.uid, machineId: m.machineId, nodeId: m.nodeId,
        nodeAddr: p?.nodeAddr ?? null, givenMemoryGB: m.givenMemoryGB ?? p?.givenMemoryGB ?? null, online: p !== undefined,
        ready: isReady(p),
      }
    })
    const head = isSplit(loom) ? a.head[loom.id] ?? null : null
    return [{
      loomId: loom.id, network: loom.network, layout: loom.layout, modelId: loom.modelId,
      config: { ...config, ...approvedAmounts(member, config) }, peers,
      head: head === null ? null : { machineId: head.machineId },
    }]
  })
}
