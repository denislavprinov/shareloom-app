// One loom: its hero, with what the loom holds and the tabs, then the tab. Only members see the tabs; anyone else goes
// to the join check. Owners of open looms also get Requests and Settings.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { normaliseLoomId } from '../../checks/loomId'
import { artFor } from '../../components/art'
import { MChip } from '../../components/MChip'
import { Page } from '../../components/Page'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { isSplit } from '../../data/layout'
import { subscribeLoom } from '../../data/looms'
import { leaveLoom, subscribeMembers } from '../../data/members'
import { subscribeHead, subscribePresence } from '../../data/presence'
import type { Head, Loom, Member, Presence, UsageDoc } from '../../data/types'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import { go, useRoute, type Route } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { resubscribing } from '../common/background'
import { CopyButton } from '../common/CopyButton'
import { firstName, gbText } from '../common/format'
import { useLooms } from '../common/LoomsContext'
import { combBars, heroSide, isReady, loomMemoryState, ringPct, type LoomMemoryState } from '../common/loomState'
import { netLabel } from '../common/parts'
import { href, type LoomTab } from '../routes'
import { Comb } from './Comb'
import { Overview, type PresenceFeed } from './Overview'
import { Requests } from './Requests'
import { Ring } from './Ring'
import { Settings } from './Settings'
import { UseTab } from './UseTab'

const DAY_MS = 86_400_000
const NO_MEMBERS: Member[] = []

/** Today's UTC usage day; moves on at midnight UTC. */
function useUsageDay(): string {
  const [day, setDay] = useState(() => usageDay(new Date()))
  useEffect(() => {
    const timer = setTimeout(() => setDay(usageDay(new Date())), DAY_MS - (Date.now() % DAY_MS) + 1000)
    return () => clearTimeout(timer)
  }, [day])
  return day
}

export function LoomView() {
  const route = useRoute()
  const raw = route.args[0] ?? ''
  const id = normaliseLoomId(raw)
  return <LoomFor key={id ?? raw} id={id} raw={raw} route={route} />
}

/** One loom ID: a new ID starts from nothing, with its own listeners. */
function LoomFor({ id, raw, route }: { id: string | null; raw: string; route: Route }) {
  const { user, identity } = useSession()
  const uid = user.uid
  const looms = useLooms()
  const role = id ? looms.roleIn(id) : null
  const isMember = role !== null
  const [loom, setLoom] = useState<Loom | null | undefined>(id ? undefined : null)
  // Null until the first snapshot: an empty list would read as a loom nobody has given to.
  const [members, setMembers] = useState<Member[] | null>(null)
  const [presence, setPresence] = useState<Record<string, Presence>>({})
  const [presenceFeed, setPresenceFeed] = useState<PresenceFeed>('waiting')
  // The head, for the Overview's "· head"; the hero draws nothing from it.
  const [head, setHead] = useState<Head | null>(null)
  const [usage, setUsage] = useState<UsageDoc[]>([])
  const day = useUsageDay()
  // Set before leaveLoom: the membership listener fires before the write resolves, and must not send us to the join check.
  const leaving = useRef(false)
  const [leaveBusy, setLeaveBusy] = useState(false)
  // A tab picked here, and the route it was picked on: a later navigation (a link, Back) wins over it.
  const [picked, setPicked] = useState<{ tab: LoomTab; on: Route } | null>(null)

  useEffect(() => {
    if (!id) return
    return subscribeLoom(id, setLoom, {
      onError: (e) => {
        console.warn('Loading the loom failed', e)
        setLoom(null)
      },
    })
  }, [id])

  // Members, presence and usage are readable by members only. A loom opened right after it was created can see its
  // first listener refused before the membership lands, so each one subscribes again after an error.
  useEffect(() => {
    if (!id || !isMember) return
    const offs = [
      resubscribing((onError) => subscribeMembers(id, setMembers, { onError })),
      resubscribing((onError) => subscribePresence(id, (p) => {
        setPresence(p)
        setPresenceFeed('live')
      }, {
        onError: (e) => {
          setPresence({})
          setPresenceFeed('refused')
          onError(e)
        },
      })),
    ]
    return () => {
      for (const off of offs) off()
    }
  }, [id, isMember])
  useEffect(() => {
    if (!id || !isMember) return
    return resubscribing((onError) => subscribeUsageForDay(id, day, setUsage, { onError }))
  }, [id, isMember, day])
  const splits = loom ? isSplit(loom) : false
  useEffect(() => {
    if (!id || !isMember || !splits) return
    return resubscribing((onError) => subscribeHead(id, setHead, { onError }))
  }, [id, isMember, splits])

  useEffect(() => {
    if (looms.ready && !isMember && !leaving.current) go(href.joinCheck(id ?? raw))
  }, [looms.ready, isMember, id, raw])

  async function leave(l: Loom) {
    if (leaving.current) return
    leaving.current = true
    setLeaveBusy(true)
    try {
      await leaveLoom(l.id, uid)
      announce(`Left ${l.name}`)
      go(href.myLooms())
    } catch (e) {
      console.warn('Leaving the loom failed', e)
      leaving.current = false
      setLeaveBusy(false)
      announce('Couldn’t leave the loom. Try again.')
    }
  }

  const model = loom ? modelById(loom.modelId) : undefined
  const me = id ? looms.mine.find((m) => m.loom.id === id) : undefined
  // The same requests as the sidebar badge and the My looms pill.
  const requests = id ? looms.requestsByLoom[id] ?? [] : []
  const tabs: SegmentedOption<LoomTab>[] = [
    { value: 'overview', label: 'Overview' },
    { value: 'use', label: 'Use' },
    ...(role === 'owner' && loom?.status === 'open' ? [
      { value: 'requests', label: <>Requests{requests.length > 0 && <>{' '}<span className="badge">{requests.length}</span></>}</> },
      { value: 'settings', label: 'Settings' },
    ] satisfies SegmentedOption<LoomTab>[] : []),
  ]
  const title = titleLines(loom?.name ?? id ?? raw)
  const wanted = picked?.on === route ? picked.tab : route.args[1]
  const tab = tabs.find((t) => t.value === wanted)?.value ?? 'overview'

  /** Rewrites the hash without a hashchange, so the shell leaves the focus on the tab rather than the h1. */
  const pick = (t: LoomTab) => {
    if (!id) return
    history.replaceState(null, '', href.loom(id, t === 'overview' ? undefined : t))
    setPicked({ tab: t, on: route })
  }

  // A member from before amounts counts what its presence or (mine) its config says, or every old loom reads short.
  const givenOf = (m: Member) => m.givenMemoryGB ?? presence[m.machineId]?.givenMemoryGB ?? (m.uid === uid ? me?.config?.memoryGB ?? null : null)
  // Null until the first members snapshot: a split's state is what its members give, and no list isn't an empty one.
  const memory = loom && model && members ? loomMemoryState({
    layout: loom.layout, needGB: model.memoryGB, memberCount: loom.memberCount, cap: loom.cap,
    givers: members.map((m) => ({
      givenGB: givenOf(m),
      // Presence that isn't live says nothing about who's online.
      ready: presenceFeed === 'live' ? isReady(presence[m.machineId]) : true,
    })),
  }) : null
  // Short online counts too, as it does in the core: a worker still reads Serving for minutes after its head lets go.
  // A closed loom is never short: it won't start, and `loomMemoryState` has no status to know that.
  const short = loom?.status !== 'closed' && (memory?.readyShortBy ?? 0) > 0
  // A usage doc outlives its member, and a removed member's requests are nobody's share. Until the first snapshot nobody is known to be removed.
  const todaysUsage = members ? usage.filter((u) => members.some((m) => m.uid === u.uid)) : usage
  const member = loom && role && model ? { loom, role, model } : null
  const inTabs = looms.ready ? member : null

  return (
    <Page
      art={model ? artFor(model.id) : 'all'} modelId={model?.id} title={title.first} titleSecond={title.second}
      eyebrow={loom && role && <HeroEyebrow loom={loom} owner={role === 'owner'} />}
      chips={loom && model && <HeroChips loom={loom} model={model} short={short} />}
      side={member && heroSideFor({ ...member, memory, short, members: members ?? NO_MEMBERS, presence, usage: todaysUsage, uid, machineId: identity?.machineId ?? null })}
      foot={loom && (
        <>
          {inTabs && <Segmented label="Loom sections" className="seg--dark" value={tab} options={tabs} onChange={pick} />}
          <div className="row">
            <span className="hint">Loom ID</span>
            <span className="mono" style={{ fontSize: 14 }}>{loom.id}</span>
            <CopyButton text={loom.id} what="loom ID" />
          </div>
        </>
      )}
    >
      {loom === null && <p className="empty">No loom with that ID.</p>}
      {loom && looms.ready && role && !model && <p className="empty">Update Shareloom to use this loom.</p>}
      {inTabs && (
        <div id="tab-panel">
          {tab === 'overview' && (
            <>
              <Overview loom={inTabs.loom} model={inTabs.model} members={members ?? NO_MEMBERS} presence={presence} presenceFeed={presenceFeed} usage={todaysUsage} role={inTabs.role} head={head} me={me} memory={memory} givenOf={givenOf} />
              {inTabs.role === 'member' && <LeaveLoom loom={inTabs.loom} busy={leaveBusy} onLeave={() => void leave(inTabs.loom)} />}
            </>
          )}
          {tab === 'use' && <UseTab loom={inTabs.loom} model={inTabs.model} />}
          {tab === 'requests' && <Requests loom={inTabs.loom} model={inTabs.model} requests={requests} />}
          {tab === 'settings' && <Settings loom={inTabs.loom} model={inTabs.model} members={members ?? NO_MEMBERS} />}
        </div>
      )}
    </Page>
  )
}

/** A name's last word is the title's second line, as on the canvas; one word has none. */
function titleLines(name: string): { first: string; second: string | undefined } {
  const cut = name.lastIndexOf(' ')
  return cut < 0 ? { first: name, second: undefined } : { first: name.slice(0, cut), second: name.slice(cut + 1) }
}

function HeroEyebrow({ loom, owner }: { loom: Loom; owner: boolean }) {
  const net = netLabel(loom, true)
  return (
    <>
      {owner ? <span className="tag tag--owner-dark">Owner</span> : 'Member'}
      <i className="pipe" />
      {owner ? net : `owned by ${loom.ownerName}`}
      <i className="pipe" />
      {!owner ? net : loom.visibility === 'private' ? 'Private' : 'Public'}
      {loom.status === 'closed' && <><i className="pipe" />Closed</>}
    </>
  )
}

function HeroChips({ loom, model, short }: { loom: Loom; model: CatalogueModel; short: boolean }) {
  const size = `${gbText(model.sizeGB)} GB`
  const held = !isSplit(loom) ? `${size} · full copy on every machine` : `${short ? `Needs ${gbText(model.memoryGB)} GB` : size} · ${model.layers} layers`
  return <><MChip model={model} dark /><span className="hint num">{held}</span></>
}

/** The hero's right side; nothing for a split until its members are in, because an empty list would read as Memory 0%. */
function heroSideFor(a: {
  loom: Loom; model: CatalogueModel; memory: LoomMemoryState | null; short: boolean; members: Member[]; presence: Record<string, Presence>
  usage: UsageDoc[]; uid: string; machineId: string | null
}): ReactNode {
  const holders = holdersOf(a.members, a.presence)
  const seats = <Ring label="Seats" pct={ringPct(a.loom.memberCount, a.loom.cap)} tone="cyan" />
  const side = heroSide({ layout: a.loom.layout, placed: holders.length > 0, short: a.short })
  if (side === 'share-rings') {
    return <div className="rings">{seats}<Ring label="Your share" pct={yourShare(a.usage, a.uid)} tone="volt" /></div>
  }
  if (!a.memory) return null
  if (side === 'memory-rings') {
    if (a.loom.status === 'closed') return <div className="rings">{seats}</div>
    return <div className="rings"><Ring label="Memory" pct={ringPct(a.memory.given, a.memory.need)} tone="lime" />{seats}</div>
  }
  const mine = holders.find((h) => h.machineId === a.machineId)
  const machines = `${holders.length} ${holders.length === 1 ? 'machine' : 'machines'}`
  return (
    <Comb
      bars={combBars(a.model.layers, holders, a.machineId ?? '')}
      title={mine ? `${machines} · You ${mine.layers[0]}–${mine.layers[1]}` : machines}
      ariaLabel={`${a.model.layers} layers by machine: ${holders.map((h) => `${h.machineId === a.machineId ? 'You' : firstName(h.name)} ${h.layers[1] - h.layers[0] + 1}`).join(', ')}`}
    />
  )
}

/** The members holding layers, by their first layer. */
function holdersOf(members: Member[], presence: Record<string, Presence>) {
  const byUid = new Map(members.map((m) => [m.uid, m]))
  return Object.entries(presence).flatMap(([machineId, p]) => {
    const member = byUid.get(p.uid)
    return p.layers && member ? [{ machineId, name: member.displayName, layers: p.layers }] : []
  }).sort((a, b) => a.layers[0] - b.layers[0])
}

/** My part of today's requests, 0 before there are any. */
function yourShare(usage: UsageDoc[], uid: string): number {
  let total = 0
  let mine = 0
  for (const u of usage) {
    total += u.requestsServed
    if (u.uid === uid) mine += u.requestsServed
  }
  return ringPct(mine, total)
}

/** A member's way out, behind an inline confirm. */
function LeaveLoom({ loom, busy, onLeave }: { loom: Loom; busy: boolean; onLeave: () => void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  return (
    <div>
      <button
        type="button" className="btn btn--danger" ref={button}
        aria-expanded={open} aria-controls="leave-confirm" onClick={() => setOpen((o) => !o)}
      >
        Leave loom
      </button>
      <div className="confirm" id="leave-confirm" hidden={!open}>
        <span>Your machine stops serving {loom.name}. Its model stays on this machine.</span>
        <button
          type="button" className="btn btn--line btn--s"
          onClick={() => {
            setOpen(false)
            button.current?.focus()
          }}
        >
          Stay
        </button>
        <button type="button" className="btn btn--ink btn--s" disabled={busy} onClick={onLeave}>Leave loom</button>
      </div>
    </div>
  )
}
