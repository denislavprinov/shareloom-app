// A loom's Requests tab (owners): the machines waiting to join, with what they reported and the checks they passed.
import { useId, useRef, useState } from 'react'
import { approveJoinRequest, declineJoinRequest } from '../../data/requests'
import type { CheckId, JoinRequest, Loom } from '../../data/types'
import { announce } from '../common/announce'
import { ago, deviceLabel, gbText } from '../common/format'
import { Hint } from '../common/Hint'

const TICK = (
  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 6.2 5 8.6 9.6 3.6" />
  </svg>
)

// One chip per check the request carries; download, upload and latency share the Net chip.
const CHIPS: [string, CheckId[]][] = [
  ['CPU', ['cpu']], ['GPU', ['gpu']], ['RAM', ['ram']], ['OS', ['os']], ['Net', ['down', 'up', 'latency']],
  ['Holds whole model', ['whole-model']], ['Same network', ['same-network']], ['Disk', ['disk']],
]

export function Requests({ loom, requests }: { loom: Loom; requests: JoinRequest[] }) {
  const heading = useRef<HTMLHeadingElement>(null)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const full = loom.memberCount >= loom.cap

  /** One decision at a time: a second click while one is in flight does nothing. */
  async function decide(r: JoinRequest, approve: boolean) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      if (approve) await approveJoinRequest(loom.id, r)
      else await declineJoinRequest(loom.id, r.uid)
      heading.current?.focus()
      announce(`${approve ? 'Approved' : 'Declined'} ${r.displayName}`)
    } catch (e) {
      console.warn('Deciding a join request failed', e)
      announce('Couldn’t update the request.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <section>
      <div className="section-head">
        <div className="label-row">
          <h2 tabIndex={-1} ref={heading}>Requests</h2>
          <Hint about="requests">Machines that passed every check. They join when you approve.</Hint>
        </div>
        <span className="hint num">{requests.length} waiting · {loom.memberCount} of {loom.cap} members</span>
      </div>
      {requests.length > 0 ? (
        <div className="req-list">
          {requests.map((r) => (
            <RequestRow
              key={r.uid} request={r} full={full} busy={busy}
              onApprove={() => void decide(r, true)} onDecline={() => void decide(r, false)}
            />
          ))}
        </div>
      ) : <p className="empty">No requests.</p>}
    </section>
  )
}

function RequestRow({ request: r, full, busy, onApprove, onDecline }: {
  request: JoinRequest; full: boolean; busy: boolean; onApprove: () => void; onDecline: () => void
}) {
  const fullHint = useId()
  const m = r.machine
  const passed = CHIPS.filter(([, ids]) => ids.some((id) => r.checks[id]?.pass)).map(([label]) => label)
  return (
    <article className="req">
      <div className="req__who"><b>{r.displayName}</b><span className="hint">{ago(r.createdAt.toDate())}</span></div>
      <dl className="facts">
        <div className="kv"><dt>Device</dt><dd>{deviceLabel(m)}</dd></div>
        <div className="kv"><dt>Memory</dt><dd>{gbText(m.ramGB)} GB</dd></div>
        <div className="kv"><dt>GPU</dt><dd>{m.gpuModel ? `${m.gpuModel}${m.vramGB ? ` ${gbText(m.vramGB)} GB` : ''}` : 'None'}</dd></div>
        <div className="kv"><dt>OS</dt><dd>{m.osVersion}</dd></div>
        {m.speed && <div className="kv"><dt>Speed</dt><dd>{gbText(m.speed.downMbps)} ↓ / {gbText(m.speed.upMbps)} ↑ Mbps</dd></div>}
      </dl>
      <ul className="chips" aria-label="Checks passed">
        {passed.map((c) => <li key={c} className="chip">{TICK}{c}</li>)}
      </ul>
      <div className="req__actions">
        <div className="req__btns">
          <button type="button" className="btn btn--glass btn--sm" disabled={busy} onClick={onDecline}>
            Decline{' '}<span className="sr">{r.displayName}</span>
          </button>
          <button
            type="button" className="btn btn--dark btn--sm" disabled={busy || full}
            aria-describedby={full ? fullHint : undefined} onClick={onApprove}
          >
            Approve{' '}<span className="sr">{r.displayName}</span>
          </button>
        </div>
        {full && <p className="hint" id={fullHint}>Loom is full. Raise the cap or remove a member.</p>}
      </div>
    </article>
  )
}
