// My looms: the looms this person is in (owned first) with this machine's part in each, then the looms they asked to
// join; beside them, the downloads running here and the requests waiting on the looms they own.
import { useEffect, useMemo, useRef, useState } from 'react'
import { modelById } from '../../catalogue/catalogue'
import { threadOf } from '../../components/art'
import { Card } from '../../components/Card'
import { DotNumeral } from '../../components/DotNumeral'
import { Go } from '../../components/Go'
import { Icon } from '../../components/Icon'
import { MChip } from '../../components/MChip'
import { Page } from '../../components/Page'
import { Seats } from '../../components/Seats'
import { Tile } from '../../components/Tile'
import { Who } from '../../components/Who'
import { isSplit } from '../../data/layout'
import { withdrawJoinRequest } from '../../data/requests'
import type { JoinRequest, Loom } from '../../data/types'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { ago, fmt, gbText } from '../common/format'
import { useLooms, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { netLabel } from '../common/parts'
import { usedHereGB } from '../common/runtimeLooms'
import { myStatus, type StatusView } from '../common/status'
import { StatusPill } from '../common/StatusPill'
import { modelRows, type ModelRow } from '../machine/modelRows'
import { href } from '../routes'
import { Mesh } from './Mesh'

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

const lrowClass = (modelId: string) => {
  const thread = threadOf(modelId)
  return thread === null ? 'lrow' : `lrow t${thread}`
}

function RowIcon() {
  return <span className="itile itile--t itile--s" aria-hidden="true"><Icon name="looms" size={20} bold /></span>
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
    <article className={lrowClass(loom.modelId)}>
      <RowIcon />
      <div className="lrow__name">
        <h3>{loom.name}</h3>
        <div className="lrow__chips">
          <MChip model={chip} />
          <span className="tag">{netLabel(loom, false)}</span>
          <span className={owner ? 'tag tag--owner' : 'tag'}>{owner ? 'Owner' : 'Member'}</span>
          {loom.status === 'closed' && <span className="tag">Closed</span>}
          {owner && requests > 0 && (
            <a className="pillbtn" href={href.loom(loom.id, 'requests')}>
              <span className="badge">{requests}</span>{' '}{requests === 1 ? 'request' : 'requests'}
            </a>
          )}
        </div>
        <Seats count={loom.memberCount} cap={loom.cap} />
      </div>
      <div className="lrow__cell"><span className="lrow__k">This machine</span><StatusPill status={status} /></div>
      <div className="lrow__cell"><span className="lrow__k">Served</span><span className="lrow__served">{fmt(served?.mine ?? 0)}</span></div>
      <div className="lrow__act">
        <a className="btn btn--line btn--s" href={href.loom(loom.id)}>Open{' '}<span className="sr">{loom.name}</span></a>
        <a className="btn btn--ink btn--s" href={href.loom(loom.id, 'use')}>Use{' '}<span className="sr">{chip.name}</span></a>
      </div>
    </article>
  )
}

/** A loom this person asked to join; the owner hasn't answered yet. */
function RequestedRow({ loom, busy, onWithdraw }: { loom: Loom; busy: boolean; onWithdraw: () => void }) {
  const chip = modelById(loom.modelId) ?? { id: loom.modelId, name: loom.modelId }
  const status: StatusView = { kind: 'waiting', label: 'Waiting for approval', sub: `${loom.ownerName} approves requests`, progress: null }
  return (
    <article className={lrowClass(loom.modelId)}>
      <RowIcon />
      <div className="lrow__name">
        <h3>{loom.name}</h3>
        <div className="lrow__chips"><MChip model={chip} /><span className="tag">{netLabel(loom, false)}</span><span className="tag">Requested</span></div>
        <Seats count={loom.memberCount} cap={loom.cap} />
      </div>
      <div className="lrow__cell"><span className="lrow__k">This machine</span><StatusPill status={status} /></div>
      <div className="lrow__cell"><span className="lrow__k">Served</span><span className="lrow__served">–</span></div>
      <div className="lrow__act">
        <button type="button" className="btn btn--line btn--s" disabled={busy} onClick={onWithdraw}>
          Withdraw{' '}<span className="sr">request to {loom.name}</span>
        </button>
      </div>
    </article>
  )
}

/** A download's card. The share is of the size the core reports, as the row's pill says it; before its first report, of the catalogue's. */
function meshOf(r: ModelRow, progress: LoomsState['progress']) {
  const reported = progress[r.modelId]?.total ?? 0
  const total = reported > 0 ? reported : (modelById(r.modelId)?.sizeGB ?? 0) * 1e9
  const pct = total > 0 ? Math.min(100, Math.floor((r.bytes * 100) / total)) : 0
  return { modelId: r.modelId, name: r.name, pct, detail: `${r.sizeText} · ${r.inUseBy.join(', ')}` }
}

const requestLine = (r: JoinRequest) => `${ago(r.createdAt.toDate())} · ${r.offer ? `offers ${gbText(r.offer.memoryGB)} GB` : 'No offer (older app)'}`

/** The people waiting on one loom this person owns. */
function WaitingForYou({ loom, requests }: { loom: Loom; requests: JoinRequest[] }) {
  return (
    <section className="card waiting-card">
      <h2 className="two"><span>Waiting for you</span>{' '}<span>{loom.name}</span></h2>
      {requests.map((r) => <Who key={r.uid} name={r.displayName} sub={requestLine(r)} />)}
      <Go href={href.loom(loom.id, 'requests')}>Review requests</Go>
    </section>
  )
}

export function MyLooms() {
  const { user, identity } = useSession()
  const uid = user.uid
  const { ready, mine, pending, requestsByLoom, pendingTotal, progress, diskUsage } = useLooms()
  const { probe } = useMachine()
  const [withdrawing, setWithdrawing] = useState<ReadonlySet<string>>(() => new Set())
  const inFlight = useRef(new Set<string>())   // by loom ID; a second click while one is in flight does nothing
  const rows = useMemo(() => [...mine].sort(ownerFirst), [mine])
  const served = useServedToday(uid, mine.map((m) => m.loom.id))

  async function withdraw(loomId: string) {
    if (inFlight.current.has(loomId)) return
    inFlight.current.add(loomId)
    setWithdrawing(new Set(inFlight.current))
    try {
      await withdrawJoinRequest(loomId, uid)
      announce('Request withdrawn')
      document.querySelector<HTMLElement>('h1')?.focus()   // the row goes away with the request; `Page` owns the h1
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
  const given = identity ? usedHereGB(mine, identity.machineId) : 0
  const any = mine.length > 0 || pending.length > 0
  const downloads = modelRows({ diskUsage, progress, mine }).filter((r) => r.state === 'downloading')
  const waiting = rows.filter((m) => requestsByLoom[m.loom.id]?.length)

  return (
    <Page
      art="all" title="My" titleSecond="looms" titleOneLine
      eyebrow={ready && any && <>{owned} owned{' '}<i className="pipe" />{' '}{mine.length - owned} joined</>}
      side={(
        <div className="row">
          <a className="btn btn--glass" href={href.discover()}>Find a loom</a>
          <a className="btn btn--white" href={href.create()}><Icon name="plus" size={16} bold />Create loom</a>
        </div>
      )}
    >
      {ready && (!any ? <p className="empty">No looms yet.</p> : (
        <>
          <div className="tiles tiles--mine">
            <Tile label="Looms" sub={`${owned} owned`} icon="looms" tone="peach"><DotNumeral value={mine.length} /></Tile>
            <Tile label="Served" sub="today" icon="bars" tone="peri"><DotNumeral value={fmt(servedToday)} /></Tile>
            <Tile label="Memory" sub="given" icon="ram" tone="lilac">
              <DotNumeral value={gbText(given)} unit={probe ? `of ${gbText(probe.usableModelMemoryGB)} GB` : 'GB'} size="m" />
            </Tile>
            <Tile label="Requests" sub="waiting" icon="inbox" tone="mint"><DotNumeral value={pendingTotal} /></Tile>
          </div>
          <div className="mine">
            <Card title="Your looms" hint="Served counts today">
              {rows.map((m) => (
                <LoomRow key={m.loom.id} m={m} requests={requestsByLoom[m.loom.id]?.length ?? 0} served={served[m.loom.id]} progress={progress} />
              ))}
              {pending.map(({ loom }) => (
                <RequestedRow key={loom.id} loom={loom} busy={withdrawing.has(loom.id)} onWithdraw={() => void withdraw(loom.id)} />
              ))}
            </Card>
            {(downloads.length > 0 || waiting.length > 0) && (
              <div className="mine__side">
                {downloads.map((r) => <Mesh key={r.modelId} {...meshOf(r, progress)} />)}
                {waiting.map((m) => <WaitingForYou key={m.loom.id} loom={m.loom} requests={requestsByLoom[m.loom.id]} />)}
              </div>
            )}
          </div>
        </>
      ))}
    </Page>
  )
}
