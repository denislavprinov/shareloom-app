// Small pieces of markup shared by the views: the mockup's helpers of the same purpose, same classes.
import type { CSSProperties } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import type { CardState, ReqGroup } from '../../checks/evaluate'
import { Icon } from '../../components/Icon'
import { isSplit } from '../../data/layout'
import type { LoomDoc, Minimums, NetworkMode, OsFamily } from '../../data/types'
import { gbText, osName } from './format'
import type { StatusView } from './status'
import { threadVar } from './threads'

export function ModelChip({ model }: { model: Pick<CatalogueModel, 'id' | 'name'> }) {
  return (
    <span className="model glass glass--chip" style={{ '--c': threadVar(model.id) } as CSSProperties}>
      <i className="dot" />{model.name}
    </span>
  )
}

type NetLoom = Pick<LoomDoc, 'network' | 'layout'>

/** A loom's network as the chip (short) or the tag (long) says it; a split internet loom says so in both. */
// oxlint-disable-next-line react/only-export-components
export function netLabel(loom: NetLoom, long: boolean): string {
  if (loom.network === 'lan') return long ? 'Local network' : 'Local'
  return isSplit(loom) ? 'Internet · Split' : 'Internet'
}

export function NetChip({ loom }: { loom: NetLoom }) {
  return <span className="net-chip">{netLabel(loom, false)}</span>
}

export function NetTag({ loom }: { loom: NetLoom }) {
  return <span className="tag"><Icon name={loom.network === 'internet' ? 'cloud' : 'lan'} size={13} />{netLabel(loom, true)}</span>
}

export function VisTag({ visibility }: { visibility: LoomDoc['visibility'] }) {
  return visibility === 'private'
    ? <span className="tag"><Icon name="lock" size={13} />Private</span>
    : <span className="tag"><Icon name="globe" size={13} />Public</span>
}

export function Meter({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0
  return <span className="meter" aria-hidden="true"><i style={{ width: `${pct}%` }} /></span>
}

export function MembersMeter({ count, cap }: { count: number; cap: number }) {
  return (
    <span className="members-meter">
      <Icon name="users" size={15} />
      <b className="num"><span className="sr">Members </span>{count} / {cap}</b>
      <Meter value={count} max={cap} />
    </span>
  )
}

export function StateBadge({ state }: { state: CardState }) {
  const mark = state.kind === 'qualify' ? <Icon name="check" size={16} />
    : state.kind === 'below' ? <Icon name="x" size={16} />
    : state.kind === 'full' ? <Icon name="users" size={16} />
    : <i className="dot" />
  return <span className={`state state--${state.kind}`}>{mark}<span>{state.text}</span></span>
}

const OS_ORDER: OsFamily[] = ['macos', 'windows', 'linux']

function gpuText(m: Minimums): string {
  if (m.gpu === 'none') return 'not needed'
  if (m.gpu === 'any') return 'any'
  return `${gbText(m.vramGB ?? 0)} GB`
}

function netText(m: Minimums): string {
  const parts: string[] = []
  if (m.downMbps !== null || m.upMbps !== null) parts.push(`${m.downMbps ?? 'any'} ↓ / ${m.upMbps ?? 'any'} ↑ Mbps`)
  if (m.latencyMs !== null) parts.push(`${m.latencyMs} ms`)
  return parts.join(' · ')
}

/** A loom's minimums as a compact list; groups the machine falls short in are marked `is-short`. Lan looms have no Net item. */
export function ReqList({ minimums: m, network, shortGroups }: { minimums: Minimums; network: NetworkMode; shortGroups: ReqGroup[] }) {
  const os = OS_ORDER.filter((f) => m.os.includes(f)).map(osName)
  const items: [ReqGroup, string, string][] = [
    ['cpu', 'CPU', `${m.cpuCores} cores`],
    ['gpu', 'GPU', gpuText(m)],
    ['ram', 'RAM', `${gbText(m.ramGB)} GB`],
    ['os', 'OS', os.length ? os.join(' / ') : 'none picked'],
  ]
  const net = network === 'internet' ? netText(m) : ''
  if (net) items.push(['net', 'Net', net])
  return (
    <ul className="reqs" aria-label="Minimum requirements">
      {items.map(([group, key, value]) => (
        <li key={group} className={shortGroups.includes(group) ? 'is-short' : undefined}><span>{key}</span>{value}</li>
      ))}
    </ul>
  )
}

/** A status line, its meter while downloading, and its sub line. */
export function StatusBlock({ status, withSub = true }: { status: StatusView; withSub?: boolean }) {
  return (
    <span className="status-block">
      <span className={`status status--${status.kind}`}>{status.label}</span>
      {status.progress !== null && <Meter value={status.progress} max={100} />}
      {withSub && status.sub && <span className="hint">{status.sub}</span>}
    </span>
  )
}
