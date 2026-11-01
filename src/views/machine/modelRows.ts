// The rows of the Downloaded models list: one per model with a file here or a download running for a loom here.
import { modelById } from '../../catalogue/catalogue'
import { bytesToGB } from '../../checks/disk'
import { gbText } from '../common/format'
import type { LoomsState, MyLoom } from '../common/LoomsContext'

export interface RowLoom { id: string; name: string; note: 'closed' | 'not on this machine' | null }
export type RowState = 'ready' | 'downloading' | 'paused' | 'partial'
export interface ModelRow {
  modelId: string; name: string; inCatalogue: boolean
  bytes: number; sizeText: string; state: RowState
  looms: RowLoom[]      // this person's looms on the model
  inUseBy: string[]     // the names of those synced on this machine (`runtime !== null`)
}

const noteOf = ({ loom, runtime }: MyLoom): RowLoom['note'] =>
  loom.status === 'closed' ? 'closed' : runtime === null ? 'not on this machine' : null

export function modelRows({ diskUsage, progress, mine }: Pick<LoomsState, 'diskUsage' | 'progress' | 'mine'>): ModelRow[] {
  const below = (modelId: string) => {
    const p = progress[modelId]
    return p !== undefined && p.bytes < p.total
  }
  const syncedOn = (modelId: string) => mine.filter((m) => m.loom.modelId === modelId && m.runtime !== null)
  const ids = new Set([
    ...diskUsage.map((f) => f.modelId),
    ...Object.keys(progress).filter((id) => below(id) && syncedOn(id).length > 0),
  ])

  const row = (modelId: string): ModelRow => {
    const files = diskUsage.filter((f) => f.modelId === modelId)
    const synced = syncedOn(modelId)
    const model = modelById(modelId)
    const complete = files.some((f) => f.complete)
    // A failed download keeps its last progress, and the core reports `error`.
    const running = !complete && synced.length > 0 && below(modelId) && !synced.some((m) => m.runtime?.state === 'error')
    const bytes = running ? progress[modelId].bytes : files.reduce((n, f) => n + f.bytes, 0)
    const gb = bytesToGB(bytes)

    const held = running || synced.some((m) => m.runtime?.state === 'downloading') ? 'downloading' : 'paused'
    const state: RowState = complete ? 'ready' : synced.length > 0 ? held : 'partial'
    const sizeText = !complete && model
      ? `${gbText(Math.min(model.sizeGB, gb))} of ${gbText(model.sizeGB)} GB`
      : `${gbText(gb)} GB`

    return {
      modelId, name: model?.name ?? modelId, inCatalogue: model !== undefined, bytes, sizeText, state,
      looms: mine.filter((m) => m.loom.modelId === modelId).map((m) => ({ id: m.loom.id, name: m.loom.name, note: noteOf(m) })),
      inUseBy: synced.map((m) => m.loom.name),
    }
  }

  return [...ids].map(row).sort((a, b) => a.name.localeCompare(b.name))
}
