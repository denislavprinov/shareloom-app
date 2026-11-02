// What a machine is doing in a loom, for `StatusBlock`: this machine from `runtime_status` and its
// config, other members from presence. Pure.
import { isSplit } from '../../data/layout'
import type { LoomDoc, Presence, RuntimeStatus } from '../../data/types'
import { gbText } from './format'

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
    case 'paused': return view('paused', 'Paused', r.error ?? '')
    case 'error': return view('error', 'Error', r.error ?? '')
    default: return view('waiting', 'Idle', r?.error ?? (a.loom.network === 'lan' ? `${a.memberCount} of ${a.cap} joined` : ''))
  }
}

/**
 * `known`: the loom's presence can be read. Until then no presence says nothing about a member, so it isn't Offline.
 * `wholeHeld`: one machine holds every layer, which is why a standby stands by.
 */
export function memberStatus(a: { loom: StatusLoom; presence: Presence | undefined; known: boolean; layerCount: number; sharePct: number | null; wholeHeld?: boolean }): StatusView {
  if (!a.known) return view('unknown', 'Unknown')
  const p = a.presence
  switch (p?.state) {
    case undefined: return view('offline', 'Offline')
    case 'serving': return serving(isSplit(a.loom), p.layers, a.layerCount, a.sharePct, false)
    case 'downloading': return view('downloading', 'Downloading')
    case 'loading': return view('loading', 'Loading')
    case 'paused': return view('paused', 'Paused')
    case 'idle': return p.standby
      ? view('waiting', 'Standing by', a.wholeHeld ? 'One machine holds the model' : 'Enough machines hold the model')
      : view('waiting', 'Idle')
  }
}
