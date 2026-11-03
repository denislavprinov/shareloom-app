import { DotProgress } from '../../components/DotProgress'
import { Pill } from '../../components/Pill'
import type { StatusView } from './status'

/** A status as a pill, its dots while downloading, and its sub line. */
export function StatusPill({ status, withSub = true }: { status: StatusView; withSub?: boolean }) {
  return (
    <span className="sblock">
      <Pill kind={status.kind === 'unknown' ? 'waiting' : status.kind}>{status.label}</Pill>
      {status.progress !== null && <DotProgress value={status.progress} max={100} dots={18} light />}
      {withSub && status.sub && <span className="hint">{status.sub}</span>}
    </span>
  )
}
