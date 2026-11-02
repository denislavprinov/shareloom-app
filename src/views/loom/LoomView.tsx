// One loom: its header, then the tabs. Only members see the tabs; anyone else goes to the join check. Owners of open
// looms also get Requests and Settings.
import { useEffect, useRef, useState } from 'react'
import { modelById } from '../../catalogue/catalogue'
import { normaliseLoomId } from '../../checks/loomId'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { isSplit } from '../../data/layout'
import { subscribeLoom } from '../../data/looms'
import { leaveLoom, subscribeMembers } from '../../data/members'
import { subscribePresence } from '../../data/presence'
import type { Loom, Member, Presence, UsageDoc } from '../../data/types'
import { subscribeUsageForDay, usageDay } from '../../data/usage'
import { go, useRoute, type Route } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { resubscribing } from '../common/background'
import { CopyButton } from '../common/CopyButton'
import { gbText } from '../common/format'
import { useLooms } from '../common/LoomsContext'
import { MembersMeter, ModelChip, NetTag, StatusBlock, VisTag } from '../common/parts'
import { myStatus } from '../common/status'
import { href, type LoomTab } from '../routes'
import { Overview, type PresenceFeed } from './Overview'
import { Requests } from './Requests'
import { Settings } from './Settings'
import { UseTab } from './UseTab'

const DAY_MS = 86_400_000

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
  const { user } = useSession()
  const uid = user.uid
  const looms = useLooms()
  const role = id ? looms.roleIn(id) : null
  const isMember = role !== null
  const [loom, setLoom] = useState<Loom | null | undefined>(id ? undefined : null)
  const [members, setMembers] = useState<Member[]>([])
  const [presence, setPresence] = useState<Record<string, Presence>>({})
  const [presenceFeed, setPresenceFeed] = useState<PresenceFeed>('waiting')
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
  const wanted = picked?.on === route ? picked.tab : route.args[1]
  const tab = tabs.find((t) => t.value === wanted)?.value ?? 'overview'

  /** Rewrites the hash without a hashchange, so the shell leaves the focus on the tab rather than the h1. */
  const pick = (t: LoomTab) => {
    if (!id) return
    history.replaceState(null, '', href.loom(id, t === 'overview' ? undefined : t))
    setPicked({ tab: t, on: route })
  }

  const myShare = () => {
    let total = 0
    let mine = 0
    for (const u of usage) {
      total += u.requestsServed
      if (u.uid === uid) mine += u.requestsServed
    }
    return total > 0 ? Math.round((mine * 100) / total) : null
  }

  return (
    <>
      <header className="loom-head">
        {loom && role && (
          <p className="eyebrow">{role === 'owner' ? <span className="tag tag--owner">Owner</span> : `Member · owned by ${loom.ownerName}`}</p>
        )}
        <div className="title"><h1 tabIndex={-1}>{loom?.name ?? id ?? raw}</h1></div>
        {loom && (
          <>
            <span className="card__meta">
              {model && <><ModelChip model={model} /><span>{model.family} · {gbText(model.sizeGB)} GB</span></>}
              <NetTag loom={loom} />
              <VisTag visibility={loom.visibility} />
              {loom.status === 'closed' && <span className="net-chip">Closed</span>}
            </span>
            <dl className="facts">
              <div className="kv">
                <dt>Loom ID</dt>
                <dd><span className="id-value"><span className="mono">{loom.id}</span><CopyButton text={loom.id} what="loom ID" size="xs" /></span></dd>
              </div>
              <div className="kv"><dt>Members</dt><dd><MembersMeter count={loom.memberCount} cap={loom.cap} /></dd></div>
              {me && model && (
                <div className="kv">
                  <dt>This machine</dt>
                  <dd>
                    <StatusBlock status={myStatus({
                      loom, runtime: me.runtime, paused: me.config?.paused ?? false,
                      progress: looms.progress[loom.modelId] ?? null, sizeGB: model.sizeGB, layerCount: model.layers,
                      memberCount: loom.memberCount, cap: loom.cap, sharePct: isSplit(loom) ? null : myShare(),
                    })} />
                  </dd>
                </div>
              )}
            </dl>
          </>
        )}
      </header>
      {loom === null && <p className="empty">No loom with that ID.</p>}
      {loom && looms.ready && role && !model && <p className="empty">Update Shareloom to use this loom.</p>}
      {loom && looms.ready && role && model && (
        <>
          <div className="tabs-row">
            <Segmented label="Loom sections" className="seg--inset" value={tab} options={tabs} onChange={pick} />
          </div>
          <div id="tab-panel">
            {tab === 'overview' && (
              <>
                <Overview loom={loom} model={model} members={members} presence={presence} presenceFeed={presenceFeed} usage={usage} role={role} />
                {role === 'member' && <LeaveLoom loom={loom} busy={leaveBusy} onLeave={() => void leave(loom)} />}
              </>
            )}
            {tab === 'use' && <UseTab loom={loom} model={model} />}
            {tab === 'requests' && <Requests loom={loom} requests={requests} />}
            {tab === 'settings' && <Settings loom={loom} model={model} members={members} />}
          </div>
        </>
      )}
    </>
  )
}

/** A member's way out, behind an inline confirm. */
function LeaveLoom({ loom, busy, onLeave }: { loom: Loom; busy: boolean; onLeave: () => void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  return (
    <div className="section">
      <button
        type="button" className="btn btn--glass btn--sm btn--danger" ref={button}
        aria-expanded={open} aria-controls="leave-confirm" onClick={() => setOpen((o) => !o)}
      >
        Leave loom
      </button>
      <div className="confirm" id="leave-confirm" hidden={!open}>
        <span>Your machine stops serving {loom.name}. Its model stays on this machine.</span>
        <button
          type="button" className="btn btn--glass btn--xs"
          onClick={() => {
            setOpen(false)
            button.current?.focus()
          }}
        >
          Stay
        </button>
        <button type="button" className="btn btn--dark btn--xs" disabled={busy} onClick={onLeave}>Leave loom</button>
      </div>
    </div>
  )
}
