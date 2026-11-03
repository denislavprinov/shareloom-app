// A loom's Requests tab (owners): the machines waiting to join, with what they offer, what they reported and the checks they passed.
import { useId, useRef, useState, type CSSProperties } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { computeName } from '../../checks/give'
import { threadOf } from '../../components/art'
import { DotNumeral } from '../../components/DotNumeral'
import { Icon } from '../../components/Icon'
import { Seats } from '../../components/Seats'
import { Who } from '../../components/Who'
import { DataError } from '../../data/errors'
import { isSplit } from '../../data/layout'
import { givenTotalGB } from '../../data/looms'
import { approveJoinRequest, declineJoinRequest } from '../../data/requests'
import type { CheckId, JoinRequest, Loom } from '../../data/types'
import { announce } from '../common/announce'
import { ago, deviceLabel, gbText } from '../common/format'
import { Hint } from '../common/Hint'

// Only the checks that can block a request get a chip; hardware and speed are in the facts.
const CHIPS: [string, CheckId][] = [['Holds whole model', 'whole-model'], ['Same network', 'same-network'], ['Disk', 'disk']]

const OFFER_BAND: CSSProperties = { padding: '12px 14px', borderRadius: 14, background: 'var(--wash)' }
const OFFER_CHANGED = 'This request changed. Look again.'

export function Requests({ loom, model, requests }: { loom: Loom; model: CatalogueModel; requests: JoinRequest[] }) {
  const heading = useRef<HTMLHeadingElement>(null)
  const [busy, setBusy] = useState(false)
  // The request whose approval was refused because it was re-sent since the owner saw it.
  const [changed, setChanged] = useState<string | null>(null)
  const inFlight = useRef(false)
  const full = loom.memberCount >= loom.cap
  const thread = threadOf(model.id)
  const given = isSplit(loom) ? ` · ${gbText(givenTotalGB(loom))} of ${gbText(model.memoryGB)} GB given` : ''

  /** One decision at a time: a second click while one is in flight does nothing. */
  async function decide(r: JoinRequest, approve: boolean) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setChanged(null)
    try {
      if (approve) await approveJoinRequest(loom.id, r)
      else await declineJoinRequest(loom.id, r.uid)
      heading.current?.focus()
      announce(`${approve ? 'Approved' : 'Declined'} ${r.displayName}`)
    } catch (e) {
      if (e instanceof DataError && e.code === 'offer-changed') {
        setChanged(r.uid)
        announce(OFFER_CHANGED)
      } else {
        console.warn('Deciding a join request failed', e)
        announce('Couldn’t update the request.')
      }
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <section className="sec">
      <div className="sec-head sec-head--on" style={{ minHeight: 44 }}>
        <div className="sec-head__t">
          <h2 className="h" tabIndex={-1} ref={heading}>Requests</h2>
          <Hint about="requests">Machines asking to join, and what they offer. They join when you approve.</Hint>
        </div>
        <span className="row">
          <span className="hint num">{requests.length} waiting · {loom.memberCount} of {loom.cap} members{given}</span>
          <span className={thread === null ? undefined : `t${thread}`}><Seats dark count={loom.memberCount} cap={loom.cap} /></span>
        </span>
      </div>
      {requests.length > 0 ? (
        <div className="cols">
          {requests.map((r) => (
            <RequestRow
              key={r.uid} request={r} full={full} busy={busy} changed={changed === r.uid}
              onApprove={() => void decide(r, true)} onDecline={() => void decide(r, false)}
            />
          ))}
        </div>
      ) : <p className="empty">No requests.</p>}
    </section>
  )
}

function RequestRow({ request: r, full, busy, changed, onApprove, onDecline }: {
  request: JoinRequest; full: boolean; busy: boolean; changed: boolean; onApprove: () => void; onDecline: () => void
}) {
  const fullHint = useId()
  const m = r.machine
  const passed = CHIPS.filter(([, id]) => r.checks[id]?.pass).map(([label]) => label)
  return (
    <article className="card reqc">
      {/* `.who__n` takes the size from here; the avatar and the line under the name set their own. */}
      <div style={{ fontSize: 17 }}><Who name={r.displayName} sub={ago(r.createdAt.toDate())} /></div>
      <div className="row row--between" style={OFFER_BAND}>
        {r.offer ? (
          <>
            <span className="hint">Offers</span>
            <span className="row">
              <DotNumeral value={gbText(r.offer.memoryGB)} unit="GB" size="s" />
              <span className="hint">{r.offer.computePct}% of the {computeName(m)}</span>
            </span>
          </>
        ) : <span className="hint">No offer (older app)</span>}
      </div>
      <dl className="facts">
        <div><dt>Device</dt><dd>{deviceLabel(m)}</dd></div>
        <div><dt>Memory</dt><dd>{gbText(m.ramGB)} GB</dd></div>
        <div><dt>GPU</dt><dd>{m.gpuModel ? `${m.gpuModel}${m.vramGB ? ` ${gbText(m.vramGB)} GB` : ''}` : 'None'}</dd></div>
        <div><dt>OS</dt><dd>{m.osVersion}</dd></div>
        {m.speed && (
          <>
            <div><dt>Speed</dt><dd className="num">{gbText(m.speed.downMbps)} ↓ / {gbText(m.speed.upMbps)} ↑ Mbps</dd></div>
            <div><dt>Latency</dt><dd className="num">{gbText(m.speed.latencyMs)} ms</dd></div>
          </>
        )}
      </dl>
      <ul className="okchips" aria-label="Checks passed">
        {passed.map((c) => <li key={c}><Icon name="check" size={13} bold />{c}</li>)}
      </ul>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn--line" disabled={busy} onClick={onDecline}>
          Decline{' '}<span className="sr">{r.displayName}</span>
        </button>
        <button
          type="button" className="btn btn--ink" disabled={busy || full}
          aria-describedby={full ? fullHint : undefined} onClick={onApprove}
        >
          Approve{' '}<span className="sr">{r.displayName}</span>
        </button>
      </div>
      {changed && <p className="hint">{OFFER_CHANGED}</p>}
      {full && <p className="hint" id={fullHint}>Loom is full. Raise the cap or remove a member.</p>}
    </article>
  )
}
