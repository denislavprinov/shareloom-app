// A loom's Overview tab: who holds the model (lan: the Gauge; internet split: the Stack; copies: today's request shares),
// today's numbers and the members table. While a split is short, what each member gives takes the place of the first two.
import { Fragment, useRef, useState } from 'react'
import { initialsOf } from '../../auth/displayName'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { threadOf } from '../../components/art'
import { Card } from '../../components/Card'
import { DotNumeral } from '../../components/DotNumeral'
import { Pill } from '../../components/Pill'
import { Segs } from '../../components/Segs'
import { Tile } from '../../components/Tile'
import { avatarTone, Who } from '../../components/Who'
import { isSplit } from '../../data/layout'
import { removeMember } from '../../data/members'
import type { Head, Loom, Member, Presence, UsageDoc } from '../../data/types'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { deviceLabel, firstName, fmt, gbText } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms, type MyLoom } from '../common/LoomsContext'
import { givesText, isReady, layerShareGB, loomMemoryState, shareBars, type LoomMemoryState } from '../common/loomState'
import { StatusPill } from '../common/StatusPill'
import { memberStatus, myStatus, type StatusView } from '../common/status'
import { href } from '../routes'
import { Bars } from './Bars'
import { Gauge } from './Gauge'
import { Stack } from './Stack'

type Range = [number, number]

/** The loom's presence listener: no snapshot yet, snapshots coming, or refused (its `/acl` entry doesn't list me). */
export type PresenceFeed = 'waiting' | 'live' | 'refused'

const span = (r: Range) => r[1] - r[0] + 1
const rangeText = (r: Range) => `${r[0]}–${r[1]}`
// The table shows a status's sub line only where the share column doesn't already say it.
const TABLE_SUBS: StatusView['kind'][] = ['paused', 'offline', 'waiting']
const REMOVE_CONFIRM = 'remove-confirm'

/** The row hint: what's missing from what's given, or else what's given but not online. */
const shortHint = (m: LoomMemoryState) => (m.shortBy > 0 ? `Needs ${gbText(m.shortBy)} GB more` : `Needs ${gbText(m.readyShortBy)} GB more online`)

/** Today's requests served, by uid, and their total. */
function servedToday(usage: UsageDoc[]) {
  const byUid = new Map<string, number>()
  for (const u of usage) byUid.set(u.uid, (byUid.get(u.uid) ?? 0) + u.requestsServed)
  let total = 0
  for (const n of byUid.values()) total += n
  return { served: (uid: string) => byUid.get(uid) ?? 0, total }
}

export function Overview({ loom, model, members, presence, presenceFeed, usage, role, head, me, memory, givenOf }: {
  loom: Loom; model: CatalogueModel; members: Member[]; presence: Record<string, Presence>; presenceFeed: PresenceFeed; usage: UsageDoc[]; role: 'owner' | 'member'
  head: Head | null; me: MyLoom | undefined; memory: LoomMemoryState | null; givenOf: (m: Member) => number | null
}) {
  const { user, identity } = useSession()
  const { progress } = useLooms()
  const [removing, setRemoving] = useState<string | null>(null)
  // The one member whose Remove is waiting on its confirm.
  const [confirming, setConfirming] = useState<string | null>(null)
  const inFlight = useRef(false)
  const opener = useRef<HTMLButtonElement | null>(null)
  const table = useRef<HTMLDivElement>(null)
  const split = isSplit(loom)
  const closed = loom.status === 'closed'
  // A closed loom is never short: it won't start, and `loomMemoryState` has no status to know that.
  const short = !closed && memory && memory.readyShortBy > 0 ? memory : null
  const owner = role === 'owner'
  const { served, total } = servedToday(usage)
  const pct = (uid: string) => (total > 0 ? Math.round((served(uid) * 100) / total) : 0)
  const layersOf = (m: Member) => presence[m.machineId]?.layers ?? null
  const myMachineId = identity?.machineId ?? null
  // Presence that isn't live says nothing about who's online.
  const online = (m: Member) => presenceFeed !== 'live' || isReady(presence[m.machineId])
  const sorted = members.slice().sort(short
    // Layers count for nothing while it's short: You, then whoever gives most.
    ? (a, b) => (a.uid === user.uid ? 0 : 1) - (b.uid === user.uid ? 0 : 1) || (givenOf(b) ?? 0) - (givenOf(a) ?? 0)
    : !split
      ? (a, b) => served(b.uid) - served(a.uid)
      : (a, b) => (layersOf(a) ? 0 : 1) - (layersOf(b) ? 0 : 1) || (layersOf(a)?.[0] ?? 0) - (layersOf(b)?.[0] ?? 0))
  /** How short the loom is once `gone` has gone, by what's given: being online comes and goes, a removal doesn't. */
  const shortWithout = (gone: Member) => (closed ? 0 : loomMemoryState({
    layout: loom.layout, needGB: model.memoryGB, memberCount: loom.memberCount - 1, cap: loom.cap,
    givers: members.filter((m) => m.uid !== gone.uid).map((m) => ({ givenGB: givenOf(m), ready: online(m) })),
  }).shortBy)

  /** One removal at a time: a second click while one is in flight does nothing. */
  async function remove(m: Member) {
    if (inFlight.current) return
    inFlight.current = true
    setRemoving(m.uid)
    try {
      await removeMember(loom.id, m.uid)
      setConfirming(null)
      // The confirm and the row go, and the focus would fall to the top of the page.
      table.current?.focus()
      announce(`Removed ${m.displayName}`)
    } catch (e) {
      console.warn('Removing a member failed', e)
      announce(`Couldn’t remove ${m.displayName}. Try again.`)
    } finally {
      inFlight.current = false
      setRemoving(null)
    }
  }

  const share = (m: Member) => {
    if (!split) {
      return presence[m.machineId]?.state === 'serving' || served(m.uid) > 0 ? <>Full copy<small>{pct(m.uid)}%</small></> : 'Full copy'
    }
    const r = layersOf(m)
    return r ? <>{rangeText(r)}<small>{gbText(layerShareGB(r, model))} GB</small></> : 'none'
  }
  const gives = (m: Member) => {
    const text = givesText(m)
    return text ? <>{text.gb}<small>{text.compute}</small></> : '–'
  }

  // The listener says who's head: the core's `isHead` can lag it, and the Gauge and the Stack read the listener too.
  const myRuntime = me?.runtime ?? null
  const myView = myStatus({
    loom, runtime: myRuntime && { ...myRuntime, isHead: head?.machineId === myMachineId }, paused: me?.config?.paused ?? false,
    progress: progress[model.id] ?? null, sizeGB: model.sizeGB, layerCount: model.layers, memberCount: loom.memberCount, cap: loom.cap, sharePct: null,
  })

  // Member, Machine, Status and Actions, plus Gives on a split and Layers or Requests unless it's short.
  const columnCount = 4 + (split ? 1 : 0) + (short ? 0 : 1)

  return (
    <div className="panel-gap">
      {short
        ? <MemoryGiven loom={loom} model={model} memory={short} members={sorted} you={user.uid} owner={owner} givenOf={givenOf} online={online} />
        : (
          <div className="dash">
            {!split
              ? <RequestShare model={model} members={members} you={user.uid} served={served} total={total} />
              : <ModelSplit loom={loom} model={model} members={members} presence={presence} uid={user.uid} myMachineId={myMachineId} head={head} />}
            <div className="tiles tiles--2">
              <Tile label="Requests" sub="today" icon="bars" tone="peach"><DotNumeral value={fmt(total)} /></Tile>
              {!split
                ? <Tile label="Per machine" sub={model.name} icon="box" tone="peri"><DotNumeral value={gbText(model.memoryGB)} unit="GB" /></Tile>
                : (
                  <Tile label="Memory given" sub={`needs ${gbText(model.memoryGB)} GB`} icon="box" tone="peri">
                    {/* No list isn't an empty one: until the first members snapshot, nobody knows what's given. */}
                    <DotNumeral value={memory ? gbText(memory.given) : '–'} of={gbText(model.memoryGB)} unit="GB" size="m" />
                  </Tile>
                )}
              <Tile label="Members" sub={`of ${loom.cap}`} icon="users" tone="lilac"><DotNumeral value={loom.memberCount} of={loom.cap} /></Tile>
              <Tile label="This machine" sub={`${fmt(served(user.uid))} served today`} icon="machine" tone={split ? 'mint' : 'peach'}>
                <div className="tile__stack">
                  <StatusPill status={myView} />
                  {myView.kind === 'paused' && <a className="link" href={href.machine()}>Change in This machine</a>}
                </div>
              </Tile>
            </div>
          </div>
        )}
      <Card title="Members" hint={<span className="num">{loom.memberCount} of {loom.cap}</span>}>
        {presenceFeed === 'refused' && (
          <p className="hint presence-note">Can’t read who’s online yet. {owner ? 'Shareloom is fixing this.' : 'This clears once the owner’s Shareloom is open.'}</p>
        )}
        <div className="tblw" ref={table} tabIndex={-1}>
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Member</th>
                <th scope="col">Machine</th>
                {split && <th scope="col">Gives</th>}
                {!short && <th scope="col">{!split ? 'Requests' : 'Layers'}</th>}
                <th scope="col">Status</th>
                {owner && <th scope="col"><span className="sr">Actions</span></th>}
              </tr>
            </thead>
            <tbody>
              {sorted.map((m) => {
                const mine = m.uid === user.uid
                const status = memberStatus({
                  loom, presence: presence[m.machineId], known: presenceFeed === 'live', layerCount: model.layers,
                  sharePct: !split && total > 0 ? pct(m.uid) : null, short: short && shortHint(short),
                })
                const asking = owner && confirming === m.uid
                const leaves = asking ? shortWithout(m) : 0
                return (
                  <Fragment key={m.uid}>
                    <tr className={mine ? 'is-you' : undefined}>
                      <th scope="row"><Who name={m.displayName} you={mine} owner={m.role === 'owner'} /></th>
                      <td>{deviceLabel(m.machine)}</td>
                      {split && <td className="num">{gives(m)}</td>}
                      {!short && <td className="num">{share(m)}</td>}
                      <td><StatusPill status={status} withSub={TABLE_SUBS.includes(status.kind)} /></td>
                      {owner && (
                        <td className="act">
                          {!mine && (
                            <button
                              type="button" className="btn btn--line btn--s" disabled={removing !== null}
                              aria-expanded={asking} aria-controls={asking ? REMOVE_CONFIRM : undefined}
                              onClick={(e) => {
                                opener.current = e.currentTarget
                                setConfirming(asking ? null : m.uid)
                              }}
                            >
                              Remove{' '}<span className="sr">{m.displayName}</span>
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                    {asking && (
                      <tr>
                        <td className="tbl__confirm" colSpan={columnCount}>
                          <div className="confirm confirm--plain" id={REMOVE_CONFIRM}>
                            <span>Remove {m.displayName}? Their machine stops serving this loom.{leaves > 0 && ` That leaves it ${gbText(leaves)} GB short.`}</span>
                            <button
                              type="button" className="btn btn--line btn--s" disabled={removing !== null}
                              onClick={() => {
                                setConfirming(null)
                                opener.current?.focus()
                              }}
                            >
                              Keep
                            </button>
                            <button type="button" className="btn btn--ink btn--s" disabled={removing !== null} onClick={() => void remove(m)}>Remove</button>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  )
}

/** What a short split shows instead of who holds what: what each member chose to give, and what's still missing. */
function MemoryGiven({ loom, model, memory, members, you, owner, givenOf, online }: {
  loom: Loom; model: CatalogueModel; memory: LoomMemoryState; members: Member[]; you: string; owner: boolean
  givenOf: (m: Member) => number | null; online: (m: Member) => boolean
}) {
  const thread = threadOf(model.id) ?? undefined
  const items = members.map((m) => {
    const mine = m.uid === you
    return { key: m.uid, label: mine ? 'You' : firstName(m.displayName), gb: givenOf(m), kind: mine ? 'you' as const : 'peer' as const, dim: !online(m), thread }
  })
  const spoken = items.map((i) => `${i.kind === 'you' ? 'you' : i.label}${i.gb === null ? '' : ` ${gbText(i.gb)} GB`}`)
  if (memory.shortBy > 0) spoken.push(`${gbText(memory.shortBy)} GB short`)
  const gap = `${gbText(memory.shortBy)} GB short`
  const line = memory.state === 'short-full'
    ? `Every seat is taken and it’s still ${gap}. ${owner ? 'Raise the cap, decline small offers or remove a small giver.' : 'It starts as soon as the memory is there.'}`
    : memory.state === 'short'
      ? `It’s still ${gap}. It starts as soon as the memory is there.`
      : `Enough is given, but the machines online are ${gbText(memory.readyShortBy)} GB short. It starts as soon as they’re back.`

  return (
    <Card thread={thread} className="memgiven">
      <div className="chead">
        <div className="chead__t">
          <h2 className="h">Memory given</h2>
          <Hint about="memory given">What members chose to give, online or not. The model starts once the machines online cover it.</Hint>
        </div>
        <span className="row">
          <Pill kind="waiting">{memory.label}</Pill>
          <DotNumeral value={gbText(memory.given)} of={gbText(memory.need)} unit="GB" size="s" />
        </span>
      </div>
      <Segs
        items={[...items, { key: 'short', label: 'Short', gb: memory.shortBy, kind: 'free' }]}
        ariaLabel={`${gbText(memory.given)} of ${gbText(memory.need)} GB given: ${spoken.join(', ')}`}
      />
      <p className="hint">{line}</p>
      {owner && memory.state === 'short-full' && (
        <div className="row"><a className="btn btn--line" href={href.loom(loom.id, 'settings')}>Raise the cap</a></div>
      )}
    </Card>
  )
}

/** A split's card: which machine holds which layers, from presence. A lan loom draws the Gauge, an internet split the Stack, which also names its standbys. */
function ModelSplit({ loom, model, members, presence, uid, myMachineId, head }: {
  loom: Loom; model: CatalogueModel; members: Member[]; presence: Record<string, Presence>; uid: string; myMachineId: string | null; head: Head | null
}) {
  const lan = loom.network === 'lan'
  const byUid = new Map(members.map((m) => [m.uid, m]))
  const holders = Object.entries(presence).flatMap(([machineId, p]) => {
    const member = byUid.get(p.uid)
    return p.layers && member ? [{ machineId, member, layers: p.layers }] : []
  }).sort((a, b) => a.layers[0] - b.layers[0])
  const mine = holders.find((h) => h.machineId === myMachineId)
  const amHead = head?.machineId === myMachineId
  const toneOf = (m: Member) => (m.uid === uid ? 0 : avatarTone(m.displayName))
  const ariaLabel = `Layers by machine: ${holders.map((h) => `${h.member.displayName} ${rangeText(h.layers)}`).join(', ')}`

  /** The head's first layer, then mine; everyone else's take turns, so the ranges read apart. */
  const tickAt = (layer: number) => {
    const at = holders.findIndex((h) => layer >= h.layers[0] && layer <= h.layers[1])
    if (at < 0) return { kind: 'plain' as const }
    const holder = holders[at]
    if (holder.machineId === head?.machineId && layer === holder.layers[0]) return { kind: 'head' as const }
    if (holder.machineId === myMachineId) return { kind: 'you' as const }
    return { kind: at % 2 === 1 ? 'alt' as const : 'plain' as const }
  }

  const drawing = lan
    ? (
      <Gauge
        layerCount={model.layers}
        ticks={Array.from({ length: model.layers }, (_, layer) => tickAt(layer))}
        avatars={holders.map((h) => ({
          key: h.machineId, initials: initialsOf(h.member.displayName), title: `${h.member.displayName}, layers ${rangeText(h.layers)}`,
          index: (h.layers[0] + h.layers[1]) / 2, tone: toneOf(h.member),
        }))}
        centre={(
          <>
            <span className="hint">Your layers</span>
            <DotNumeral value={mine ? span(mine.layers) : 0} of={model.layers} size="m" />
            <span className="hint">{mine ? `${rangeText(mine.layers)}${amHead ? ' · head' : ''}` : 'none'}</span>
          </>
        )}
        ariaLabel={ariaLabel}
      />
    )
    : (
      <Stack
        blocks={holders.map((h) => {
          const you = h.machineId === myMachineId
          const who = you ? 'You' : firstName(h.member.displayName)
          const { machine } = h.member
          return {
            key: h.machineId, label: h.machineId === head?.machineId ? `${who} · head` : who, range: rangeText(h.layers), layers: h.layers,
            // A block has no room for the memory that `deviceLabel` adds on a Mac.
            device: machine.os === 'macos' ? machine.cpuModel : deviceLabel(machine),
            gb: `${gbText(layerShareGB(h.layers, model))} GB`, you,
          }
        })}
        standby={members.filter((m) => presence[m.machineId]?.standby).map((m) => ({ key: m.uid, initials: initialsOf(m.displayName), tone: toneOf(m) }))}
        ariaLabel={ariaLabel}
      />
    )

  return (
    <section className="card" style={lan ? { paddingBottom: 12 } : undefined}>
      <div className="chead" style={lan ? { marginBottom: 6 } : undefined}>
        <div className="chead__t">
          <h2 className="h">Model split</h2>
          <Hint about="the model split">{`Each machine holds a range of layers.${lan ? '' : ' Standbys keep copies.'}`}</Hint>
        </div>
      </div>
      {holders.length > 0 ? drawing : <p className="empty">Starts at about {gbText(model.memoryGB)} GB across the loom.</p>}
    </section>
  )
}

/** Copies looms: every machine holds the whole model, so a bar is one machine's share of today's requests. You always has one. */
function RequestShare({ model, members, you, served, total }: {
  model: CatalogueModel; members: Member[]; you: string; served: (uid: string) => number; total: number
}) {
  const bars = shareBars(members.filter((m) => m.uid === you || served(m.uid) > 0).map((m) => ({
    key: m.uid, label: m.uid === you ? 'You' : firstName(m.displayName), served: served(m.uid), you: m.uid === you,
  })))

  return (
    <section className="card card--night">
      <div className="chead">
        <div className="chead__t"><h2 className="two"><span>Request share</span>{' '}<span>today</span></h2></div>
        <Hint about="the request share">Every machine holds the full model. The loom shares requests between them.</Hint>
      </div>
      {total > 0
        ? <Bars items={bars} ariaLabel={`${model.name} requests today by machine: ${bars.map((b) => `${b.label} ${b.pct}%`).join(', ')}`} />
        : <p className="empty">Shares show once requests come in.</p>}
    </section>
  )
}
