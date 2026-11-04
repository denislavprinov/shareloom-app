// What a machine is doing in a loom: this machine from `runtime_status` and its
// config, other members from presence. Pure.
import { isSplit } from '../../data/layout'
import type { LoomDoc, Presence, RuntimeStatus } from '../../data/types'
import { gbText } from './format'

/** The core's reason for a loom past this machine's memory limit (`reasons::WAITS_FOR_ROOM`). No full stop. */
export const WAITS_FOR_ROOM = 'This loom waits until you pause one'

export interface StatusView { kind: 'serving' | 'downloading' | 'loading' | 'paused' | 'waiting' | 'offline' | 'unknown' | 'error'; label: string; sub: string; progress: number | null }

const view = (kind: StatusView['kind'], label: string, sub = '', progress: number | null = null): StatusView => ({ kind, label, sub, progress })

type StatusLoom = Pick<LoomDoc, 'network' | 'layout'>

function serving(split: boolean, layers: [number, number] | null, layerCount: number, sharePct: number | null, isHead: boolean): StatusView {
  if (!split) return view('serving', 'Serving', sharePct === null ? 'Full copy' : `Full copy · ${sharePct}% of requests`)
  const parts: string[] = []
  if (layers) parts.push(`layers ${layers[0]}–${layers[1]} of ${layerCount}`)
  if (isHead) parts.push('head')
  return view('serving', 'Serving', parts.join(' · '))
}

export function myStatus(a: { loom: StatusLoom; runtime: RuntimeStatus['looms'][number] | null; paused: boolean; progress: { bytes: number; total: number } | null; sizeGB: number; layerCount: number; memberCount: number; cap: number; sharePct: number | null }): StatusView {
  const r = a.runtime
  if (a.paused) return view('paused', 'Paused')
  switch (r?.state) {
    case 'downloading': {
      const p = a.progress
      const pct = p && p.total > 0 ? Math.min(100, Math.floor((p.bytes * 100) / p.total)) : 0
      const done = p && p.total > 0 ? Math.min(a.sizeGB, (a.sizeGB * p.bytes) / p.total) : 0
      return view('downloading', `Downloading ${pct}%`, `${gbText(done)} of ${gbText(a.sizeGB)} GB`, pct)
    }
    case 'loading': return view('loading', 'Loading')
    case 'serving': return serving(isSplit(a.loom), r.layers, a.layerCount, a.sharePct, r.isHead)
    case 'paused': return r.error === WAITS_FOR_ROOM ? view('waiting', 'Waiting', r.error) : view('paused', 'Paused', r.error ?? '')
    case 'error': return view('error', 'Error', r.error ?? '')
    default: return view('waiting', 'Idle', r?.error ?? (a.loom.network === 'lan' ? `${a.memberCount} of ${a.cap} joined` : ''))
  }
}

/**
 * `known`: the loom's presence can be read. Until then no presence says nothing about a member, so it isn't Offline.
 * `short`: the row hint while the loom is short, which outranks what presence says about the model: a worker reads
 * Serving for minutes after its pipes close. Offline, paused and downloading stay: they're true whatever the loom holds.
 */
export function memberStatus(a: { loom: StatusLoom; presence: Presence | undefined; known: boolean; layerCount: number; sharePct: number | null; short: string | null }): StatusView {
  if (!a.known) return view('unknown', 'Unknown')
  const p = a.presence
  const short = a.short === null ? null : view('waiting', 'Idle', a.short)
  switch (p?.state) {
    case undefined: return view('offline', 'Offline')
    case 'serving': return short ?? serving(isSplit(a.loom), p.layers, a.layerCount, a.sharePct, false)
    case 'downloading': return view('downloading', 'Downloading')
    case 'loading': return short ?? view('loading', 'Loading')
    case 'paused': return view('paused', 'Paused')
    case 'idle': return short ?? (p.standby ? view('waiting', 'Standing by') : view('waiting', 'Idle'))
  }
}
