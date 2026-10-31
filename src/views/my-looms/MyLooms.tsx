// My looms: the looms this person is in (owned first) with this machine's part in each, then the looms they asked to join.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { modelById } from '../../catalogue/catalogue'
import { Icon } from '../../components/Icon'
import { isSplit } from '../../data/layout'
import { withdrawJoinRequest } from '../../data/requests'
import type { Loom } from '../../data/types'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import { go } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { fmt, gbText } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { MembersMeter, ModelChip, NetChip, StatusBlock } from '../common/parts'
import { myStatus, type StatusView } from '../common/status'
import { threadVar } from '../common/threads'
import { href } from '../routes'

/** Today's `requestsServed` in one loom: this person's, and every member's together. */
interface Served { mine: number; total: number }

const DAY_CHECK_MS = 60_000

const ownerFirst = (a: MyLoom, b: MyLoom) => (a.role === b.role ? 0 : a.role === 'owner' ? -1 : 1)

/**
 * Today's (UTC) usage in each loom, by loom ID; a loom without a snapshot yet is missing. The day is checked every
 * minute, so the counts start again at midnight UTC even when the timers slept through it.
 */
function useServedToday(uid: string, loomIds: string[]): Record<string, Served> {
  const [day, setDay] = useState(() => usageDay(new Date()))
  const [served, setServed] = useState<{ day: string; byLoom: Record<string, Served> }>({ day, byLoom: {} })
  const key = loomIds.join(' ')

  useEffect(() => {
    const timer = setInterval(() => setDay(usageDay(new Date())), DAY_CHECK_MS)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!key) return
    const stops = key.split(' ').map((loomId) => subscribeUsageForDay(loomId, day, (docs) => {
      let mine = 0
      let total = 0
      for (const u of docs) {
        total += u.requestsServed
        if (u.uid === uid) mine += u.requestsServed
      }
      setServed((cur) => ({ day, byLoom: { ...(cur.day === day ? cur.byLoom : {}), [loomId]: { mine, total } } }))
    }))
    return () => {
      for (const stop of stops) stop()
    }
  }, [uid, key, day])

  return served.day === day ? served.byLoom : {}
}

function LoomRow({ m, requests, served, progress }: {
  m: MyLoom; requests: number; served: Served | undefined; progress: LoomsState['progress']
}) {
  const { loom, model } = m
  const owner = m.role === 'owner'
  const chip = model ?? { id: loom.modelId, name: loom.modelId }
  const status = myStatus({
    loom, runtime: m.runtime, paused: m.config?.paused ?? false, progress: progress[loom.modelId] ?? null,
    sizeGB: model?.sizeGB ?? 0, layerCount: model?.layers ?? 0, memberCount: loom.memberCount, cap: loom.cap,
    sharePct: isSplit(loom) ? null : served && served.total > 0 ? Math.round((served.mine * 100) / served.total) : null,
  })
  return (
    <article className="row" style={{ '--c': threadVar(loom.modelId) } as CSSProperties}>
      <span className="thread" aria-hidden="true" />
      <div className="row__name">
        <h3>{loom.name}</h3>
        <div className="card__meta">
          <ModelChip model={chip} />
          <NetChip loom={loom} />
          <span className={owner ? 'tag tag--owner' : 'tag'}>{owner ? 'Owner' : 'Member'}</span>
          {loom.status === 'closed' && <span className="net-chip">Closed</span>}
          {owner && requests > 0 && (
            <button type="button" className="pill-btn" onClick={() => go(href.loom(loom.id, 'requests'))}>
              <span className="badge">{requests}</span>{' '}{requests === 1 ? 'request' : 'requests'}
            </button>
          )}
        </div>
      </div>
      <div className="row__cells">
        <div className="kv"><span>Members</span><MembersMeter count={loom.memberCount} cap={loom.cap} /></div>
        <div className="kv"><span>This machine</span><StatusBlock status={status} /></div>
        <div className="kv"><span>Served today</span><b className="num">{fmt(served?.mine ?? 0)}</b></div>
      </div>
      <div className="row__actions">
        <button type="button" className="btn btn--glass btn--sm" onClick={() => go(href.loom(loom.id))}>
          Open{' '}<span className="sr">{loom.name}</span>
        </button>
        <button type="button" className="btn btn--dark btn--sm" onClick={() => go(href.loom(loom.id, 'use'))}>
          Use{' '}<span className="sr">{chip.name}</span>
        </button>
      </div>
    </article>
  )
}

/** A loom this person asked to join; the owner hasn't answered yet. */
function WaitingRow({ loom, busy, onWithdraw }: { loom: Loom; busy: boolean; onWithdraw: () => void }) {
  const chip = modelById(loom.modelId) ?? { id: loom.modelId, name: loom.modelId }
  const status: StatusView = { kind: 'waiting', label: 'Waiting for approval', sub: `${loom.ownerName} approves requests`, progress: null }
  return (
    <article className="row" style={{ '--c': threadVar(loom.modelId) } as CSSProperties}>
      <span className="thread" aria-hidden="true" />
      <div className="row__name">
        <h3>{loom.name}</h3>
        <div className="card__meta"><ModelChip model={chip} /><NetChip loom={loom} /><span className="tag">Requested</span></div>
      </div>
      <div className="row__cells">
        <div className="kv"><span>Members</span><MembersMeter count={loom.memberCount} cap={loom.cap} /></div>
        <div className="kv"><span>This machine</span><StatusBlock status={status} /></div>
        <div className="kv"><span>Served today</span><b className="num muted">–</b></div>
      </div>
      <div className="row__actions">
        <button type="button" className="btn btn--glass btn--sm" disabled={busy} onClick={onWithdraw}>
          Withdraw{' '}<span className="sr">request to {loom.name}</span>
        </button>
      </div>
    </article>
  )
}

export function MyLooms() {
  const { user } = useSession()
  const uid = user.uid
  const { ready, mine, pending, requestsByLoom, progress } = useLooms()
  const { probe } = useMachine()
  const [withdrawing, setWithdrawing] = useState<ReadonlySet<string>>(() => new Set())
  const inFlight = useRef(new Set<string>())   // by loom ID; a second click while one is in flight does nothing
  const heading = useRef<HTMLHeadingElement>(null)
  const rows = useMemo(() => [...mine].sort(ownerFirst), [mine])
  const served = useServedToday(uid, mine.map((m) => m.loom.id))

  async function withdraw(loomId: string) {
    if (inFlight.current.has(loomId)) return
    inFlight.current.add(loomId)
    setWithdrawing(new Set(inFlight.current))
    try {
      await withdrawJoinRequest(loomId, uid)
      announce('Request withdrawn')
      heading.current?.focus()   // the row goes away with the request
    } catch (e) {
      console.warn('Withdrawing the request failed', e)
      announce('Couldn’t withdraw the request. Try again.')
    } finally {
      inFlight.current.delete(loomId)
      setWithdrawing(new Set(inFlight.current))
    }
  }

  const owned = mine.filter((m) => m.role === 'owner').length
  const servedToday = mine.reduce((n, m) => n + (served[m.loom.id]?.mine ?? 0), 0)
  // What this machine runs: open looms whose config isn't paused (closed looms aren't pushed to the core).
  const given = mine.reduce((n, m) => (m.loom.status === 'open' && m.config && !m.config.paused ? n + m.config.memoryGB : n), 0)

  return (
    <>
      <header className="view-head">
        <div className="title"><h1 tabIndex={-1} ref={heading}>My looms</h1></div>
        <div className="head-actions">
          <button type="button" className="btn btn--glass btn--sm" onClick={() => go(href.discover())}>Find a loom</button>
          <button type="button" className="btn btn--dark btn--sm" onClick={() => go(href.create())}><Icon name="plus" size={16} />Create loom</button>
        </div>
      </header>
      {ready && (mine.length === 0 && pending.length === 0 ? <p className="empty">No looms yet.</p> : (
        <>
          <dl className="stats">
            <div className="kv"><dt>Looms</dt><dd>{mine.length} <small>{owned} owned</small></dd></div>
            <div className="kv">
              <dt>Served today <Hint about="served today">Requests this machine handled today, across your looms.</Hint></dt>
              <dd>{fmt(servedToday)}</dd>
            </div>
            <div className="kv">
              <dt>Memory given</dt>
              <dd>{gbText(given)} <small>{probe ? `of ${gbText(probe.usableModelMemoryGB)} GB` : 'GB'}</small></dd>
            </div>
          </dl>
          <div className="section rows">
            {rows.map((m) => (
              <LoomRow key={m.loom.id} m={m} requests={requestsByLoom[m.loom.id]?.length ?? 0} served={served[m.loom.id]} progress={progress} />
            ))}
            {pending.map(({ loom }) => (
              <WaitingRow key={loom.id} loom={loom} busy={withdrawing.has(loom.id)} onWithdraw={() => void withdraw(loom.id)} />
            ))}
          </div>
        </>
      ))}
    </>
  )
}
