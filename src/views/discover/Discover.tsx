import { useEffect, useId, useMemo, useState } from 'react'
import { modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { modelOnDiskGB } from '../../checks/disk'
import { cardFor, evaluateFit, needsMemory, type CardView } from '../../checks/fit'
import { freeGB } from '../../checks/give'
import { publicLoomIdsSeen } from '../../checks/lan'
import { Icon } from '../../components/Icon'
import { Page } from '../../components/Page'
import { getLoom, subscribePublicLooms } from '../../data/looms'
import type { Loom } from '../../data/types'
import { lanScan, type LanBeacon } from '../../ipc/commands'
import { go, useRoute } from '../../shell/router'
import { Hint } from '../common/Hint'
import { LoomCard } from '../common/LoomCard'
import { useLooms, type LoomsState } from '../common/LoomsContext'
import { useMachine, type MachineState } from '../common/MachineContext'
import { usedHereGB } from '../common/runtimeLooms'
import { href } from '../routes'
import { JoinById } from './JoinById'

const SCAN_MS = 2000
const RESCAN_MS = 30_000

/** What a card checks the disk against: nobody here has chosen an amount, and nobody gives less. */
const GIVE_FLOOR_GB = 1

interface Entry { loom: Loom; model: CatalogueModel; state: CardView }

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
 * Each loom with its model and card; a loom whose model isn't in this app's catalogue (a newer app's) can't be
 * evaluated and is left out. Lan looms were seen on this network, so their same-network row passes.
 */
function entriesFor(looms: Loom[] | null, a: {
  snapshot: MachineState['snapshot']; freeNowGB: number | null; diskUsage: LoomsState['diskUsage']; pending: LoomsState['pending']; roleIn: LoomsState['roleIn']
}): Entry[] | null {
  if (looms === null) return null
  return looms.flatMap((loom) => {
    const model = modelById(loom.modelId)
    if (!model) return []
    const evaluation = a.snapshot && evaluateFit({
      network: loom.network, layout: loom.layout, model, machine: a.snapshot,
      modelOnDiskGB: modelOnDiskGB(a.diskUsage, model), sameNetwork: true, giveGB: GIVE_FLOOR_GB,
    })
    const request = a.pending.find((p) => p.loom.id === loom.id)?.request ?? null
    const state = cardFor({
      loom, model, role: a.roleIn(loom.id), request, limitGB: a.snapshot?.usableModelMemoryGB ?? null, freeNowGB: a.freeNowGB, evaluation,
    })
    return [{ loom, model, state }]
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
  const { mine, roleIn, pending, diskUsage } = useLooms()
  const [search, setSearch] = useState('')
  const [onlyNeed, setOnlyNeed] = useState(() => route.query.get('need') === '1')
  const [publicLooms, setPublicLooms] = useState<Loom[] | null>(null)
  const networkId = probe?.networkId ?? null
  const lanLooms = useLanLooms(networkId)
  const searchId = useId()
  const needId = useId()
  const lanHeadId = useId()
  const publicHeadId = useId()

  useEffect(() => subscribePublicLooms(setPublicLooms), [])

  const freeNowGB = snapshot && freeGB(snapshot.usableModelMemoryGB, usedHereGB(mine, snapshot.machineId))
  const lan = useMemo(
    () => entriesFor(lanLooms, { snapshot, freeNowGB, diskUsage, pending, roleIn }), [lanLooms, snapshot, freeNowGB, diskUsage, pending, roleIn],
  )
  const listed = useMemo(
    () => entriesFor(publicLooms, { snapshot, freeNowGB, diskUsage, pending, roleIn }), [publicLooms, snapshot, freeNowGB, diskUsage, pending, roleIn],
  )

  const q = search.trim().toLowerCase()
  const keep = (e: Entry) => (!q || [e.loom.name, e.model.name, e.loom.ownerName, e.loom.description].join(' ').toLowerCase().includes(q))
    && (!onlyNeed || needsMemory(e.loom, e.model))
  const lanShown = lan && lan.filter(keep)
  const publicShown = listed && listed.filter(keep)
  const total = (lan?.length ?? 0) + (listed?.length ?? 0)
  const n = (lanShown?.length ?? 0) + (publicShown?.length ?? 0)

  return (
    <Page
      art="all" depth="deep" title="Discover"
      eyebrow={<><span aria-live="polite">{n === total ? `${total} looms` : `${n} of ${total} looms`}</span><i className="pipe" />Owners approve each request</>}
      side={<div className="info"><b>{'{Private}'}</b><span>Private looms aren’t listed. Ask the owner for the ID.</span></div>}
      foot={(
        <div className="tools">
          <div className="tool gl">
            <Icon name="search" />
            <label className="sr" htmlFor={searchId}>Search looms</label>
            <input
              id={searchId} type="search" placeholder="Search name, model, owner" autoComplete="off"
              value={search} onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="tool gl">
            <label className="chk chk--dark" htmlFor={needId}>
              <input type="checkbox" id={needId} checked={onlyNeed} onChange={(e) => setOnlyNeed(e.target.checked)} />
              <span className="chk__b"><Icon name="check" size={13} bold /></span>Only looms that still need memory
            </label>
          </div>
          <JoinById />
        </div>
      )}
    >
      <section className="sec" aria-labelledby={lanHeadId}>
        <div className="sec-head sec-head--on">
          <div className="sec-head__t">
            <h2 className="h" id={lanHeadId}>On this network</h2>
            <Hint about="looms on this network">Local-network looms found nearby. They only work on this network.</Hint>
            {probe && networkId === null && <span className="hint net-name"><i className="online online--off" aria-hidden="true" />Offline</span>}
            {probe?.networkName && networkId !== null && (
              <span className="hint net-name"><i className="online" aria-hidden="true" />{probe.networkName}</span>
            )}
          </div>
          {lanShown && <span className="hint num">{lanShown.length} looms</span>}
        </div>
        <Cards entries={lanShown} empty="No looms on this network." />
      </section>
      <section className="sec" aria-labelledby={publicHeadId}>
        <div className="sec-head">
          <div className="sec-head__t">
            <h2 className="h" id={publicHeadId}>Public looms</h2>
            <Hint about="public looms">Internet looms. Machines join from anywhere.</Hint>
          </div>
          {publicShown && <span className="hint num">{publicShown.length} looms</span>}
        </div>
        <Cards entries={publicShown} empty={listed?.length === 0 ? 'No public looms yet.' : 'No looms match.'} />
      </section>
    </Page>
  )
}
