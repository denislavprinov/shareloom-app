import { useEffect, useId, useMemo, useState } from 'react'
import { modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { cardState, evaluateChecks, qualifies, type CardState, type Evaluation } from '../../checks/evaluate'
import { publicLoomIdsSeen } from '../../checks/lan'
import { Icon } from '../../components/Icon'
import { getLoom, subscribePublicLooms } from '../../data/looms'
import type { Loom } from '../../data/types'
import { lanScan, type LanBeacon } from '../../ipc/commands'
import { go, useRoute } from '../../shell/router'
import { Hint } from '../common/Hint'
import { LoomCard } from '../common/LoomCard'
import { useLooms, type LoomsState } from '../common/LoomsContext'
import { useMachine, type MachineState } from '../common/MachineContext'
import { href } from '../routes'
import { JoinById } from './JoinById'

const SCAN_MS = 2000
const RESCAN_MS = 30_000
const GIB = 2 ** 30   // freeDiskGB is GiB too

const TICK = (
  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 6.2 5 8.6 9.6 3.6" />
  </svg>
)

interface Entry { loom: Loom; model: CatalogueModel; evaluation: Evaluation | null; state: CardState }

const warn = (what: string) => (e: unknown) => console.warn(`${what} failed`, e)

const listedOnLan = (l: Loom | null): l is Loom => l !== null && l.status === 'open' && l.network === 'lan' && l.visibility === 'public'

/**
 * Public lan looms seen on this network: a scan on mount, every 30 s and whenever the network changes, then each
 * announced ID read from Firestore. A failed scan counts as an empty one. Null until the first scan on this network.
 */
function useLanLooms(networkId: string | null): Loom[] | null {
  const [found, setFound] = useState<{ networkId: string | null; looms: Loom[] } | null>(null)
  useEffect(() => {
    let live = true
    let latest = 0
    const run = async () => {
      const seq = ++latest
      const scan = await lanScan(SCAN_MS).catch((e: unknown): LanBeacon[] => {
        warn('The LAN scan')(e)
        return []
      })
      const looms = await Promise.all(publicLoomIdsSeen(scan, networkId).map((id) => getLoom(id).catch((e: unknown) => {
        warn('Loading a loom seen on this network')(e)
        return null
      })))
      if (live && seq === latest) setFound({ networkId, looms: looms.filter(listedOnLan) })
    }
    void run()
    const timer = setInterval(() => void run(), RESCAN_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [networkId])
  return found?.networkId === networkId ? found.looms : null
}

/**
 * Each loom with its model and card state; a loom whose model isn't in this app's catalogue (a newer app's) can't be
 * evaluated and is left out. Lan looms were seen on this network, so their same-network row passes.
 */
function entriesFor(looms: Loom[] | null, a: {
  snapshot: MachineState['snapshot']; diskUsage: LoomsState['diskUsage']; pending: LoomsState['pending']; roleIn: LoomsState['roleIn']
}): Entry[] | null {
  if (looms === null) return null
  return looms.flatMap((loom) => {
    const model = modelById(loom.modelId)
    if (!model) return []
    const onDisk = a.diskUsage.find((f) => f.modelId === model.id)?.bytes ?? 0
    const evaluation = a.snapshot && evaluateChecks({
      network: loom.network, layout: loom.layout, minimums: loom.minimums, model, machine: a.snapshot, modelOnDiskGB: onDisk / GIB,
      sameNetwork: true,
    })
    const request = a.pending.find((p) => p.loom.id === loom.id)?.request ?? null
    const state = cardState({ evaluation, role: a.roleIn(loom.id), request, memberCount: loom.memberCount, cap: loom.cap })
    return [{ loom, model, evaluation, state }]
  })
}

function Cards({ entries, empty }: { entries: Entry[] | null; empty: string }) {
  return (
    <div className="cards">
      {entries === null ? null : entries.length === 0 ? <p className="empty">{empty}</p> : entries.map(({ loom, model, state }) => (
        <LoomCard
          key={loom.id} loom={loom} model={model} state={state}
          onAction={() => go(state.kind === 'member' ? href.loom(loom.id) : href.joinCheck(loom.id))}
        />
      ))}
    </div>
  )
}

export function Discover() {
  const route = useRoute()
  const { probe, snapshot } = useMachine()
  const { roleIn, pending, diskUsage } = useLooms()
  const [search, setSearch] = useState('')
  const [onlyQualify, setOnlyQualify] = useState(() => route.query.get('qualify') === '1')
  const [publicLooms, setPublicLooms] = useState<Loom[] | null>(null)
  const networkId = probe?.networkId ?? null
  const lanLooms = useLanLooms(networkId)
  const searchId = useId()
  const qualifyId = useId()
  const lanHeadId = useId()
  const publicHeadId = useId()

  useEffect(() => subscribePublicLooms(setPublicLooms), [])

  const lan = useMemo(() => entriesFor(lanLooms, { snapshot, diskUsage, pending, roleIn }), [lanLooms, snapshot, diskUsage, pending, roleIn])
  const listed = useMemo(
    () => entriesFor(publicLooms, { snapshot, diskUsage, pending, roleIn }), [publicLooms, snapshot, diskUsage, pending, roleIn],
  )

  const q = search.trim().toLowerCase()
  const keep = (e: Entry) => (!q || [e.loom.name, e.model.name, e.loom.ownerName, e.loom.description].join(' ').toLowerCase().includes(q))
    && (!onlyQualify || qualifies(e.evaluation))
  const lanShown = lan && lan.filter(keep)
  const publicShown = listed && listed.filter(keep)
  const total = (lan?.length ?? 0) + (listed?.length ?? 0)
  const n = (lanShown?.length ?? 0) + (publicShown?.length ?? 0)

  return (
    <>
      <header className="view-head">
        <div className="title">
          <h1 tabIndex={-1}>Discover</h1>
          <Hint about="Discover">Looms to join. Owners approve each request.</Hint>
        </div>
        <JoinById />
      </header>
      <div className="toolbar">
        <div className="search">
          <Icon name="search" size={17} />
          <label className="sr" htmlFor={searchId}>Search looms</label>
          <input
            className="input input--sm" id={searchId} type="search" placeholder="Search name, model, owner" autoComplete="off"
            value={search} onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <label className="check" htmlFor={qualifyId}>
          <input type="checkbox" id={qualifyId} checked={onlyQualify} onChange={(e) => setOnlyQualify(e.target.checked)} />
          <span className="box">{TICK}</span>Only looms I qualify for
        </label>
        <span className="toolbar__count" aria-live="polite">{n === total ? `${total} looms` : `${n} of ${total} looms`}</span>
      </div>
      <section aria-labelledby={lanHeadId}>
        <div className="section-head">
          <div className="label-row">
            <h2 id={lanHeadId}>On this network</h2>
            <Hint about="looms on this network">Local-network looms found nearby. They only work on this network.</Hint>
          </div>
          {probe && networkId === null && <span className="hint net-name"><i className="online is-offline" aria-hidden="true" />Offline</span>}
          {probe?.networkName && networkId !== null && (
            <span className="hint net-name"><i className="online" aria-hidden="true" />{probe.networkName}</span>
          )}
        </div>
        <Cards entries={lanShown} empty="No looms on this network." />
      </section>
      <section className="section" aria-labelledby={publicHeadId}>
        <div className="section-head">
          <div className="label-row">
            <h2 id={publicHeadId}>Public looms</h2>
            <Hint about="public looms">Internet looms. Machines join from anywhere and each holds the whole model.</Hint>
          </div>
        </div>
        <Cards entries={publicShown} empty={listed?.length === 0 ? 'No public looms yet.' : 'No looms match.'} />
      </section>
    </>
  )
}
