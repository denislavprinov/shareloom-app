// A loom's Overview tab: who holds the model (split looms: the layer split; copies: today's request shares), today's
// numbers and the members table.
import { useRef, useState, type CSSProperties } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { isSplit } from '../../data/layout'
import { removeMember } from '../../data/members'
import type { Loom, Member, Presence, UsageDoc } from '../../data/types'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { deviceLabel, firstName, fmt, gbText } from '../common/format'
import { Hint } from '../common/Hint'
import { StatusBlock } from '../common/parts'
import { memberStatus, type StatusView } from '../common/status'
import { threadVar } from '../common/threads'

type Range = [number, number]

/** The loom's presence listener: no snapshot yet, snapshots coming, or refused (its `/acl` entry doesn't list me). */
export type PresenceFeed = 'waiting' | 'live' | 'refused'

const span = (r: Range) => r[1] - r[0] + 1
const rangeText = (r: Range) => `${r[0]}–${r[1]}`
const machines = (n: number) => `${n} ${n === 1 ? 'machine' : 'machines'}`
// The table shows a status's sub line only where the share column doesn't already say it.
const TABLE_SUBS: StatusView['kind'][] = ['paused', 'offline', 'waiting']

/** Today's requests served, by uid, and their total. */
function servedToday(usage: UsageDoc[]) {
  const byUid = new Map<string, number>()
  for (const u of usage) byUid.set(u.uid, (byUid.get(u.uid) ?? 0) + u.requestsServed)
  let total = 0
  for (const n of byUid.values()) total += n
  return { served: (uid: string) => byUid.get(uid) ?? 0, total }
}

export function Overview({ loom, model, members, presence, presenceFeed, usage, role }: {
  loom: Loom; model: CatalogueModel; members: Member[]; presence: Record<string, Presence>; presenceFeed: PresenceFeed; usage: UsageDoc[]; role: 'owner' | 'member'
}) {
  const { user, identity } = useSession()
  const [removing, setRemoving] = useState<string | null>(null)
  const inFlight = useRef(false)
  const split = isSplit(loom)
  const owner = role === 'owner'
  const { served, total } = servedToday(usage)
  const pct = (uid: string) => (total > 0 ? Math.round((served(uid) * 100) / total) : 0)
  const layersOf = (m: Member) => presence[m.machineId]?.layers ?? null
  const wholeHeld = Object.values(presence).some((p) => p.layers !== null && span(p.layers) === model.layers)
  const sorted = members.slice().sort(!split
    ? (a, b) => served(b.uid) - served(a.uid)
    : (a, b) => (layersOf(a) ? 0 : 1) - (layersOf(b) ? 0 : 1) || (layersOf(a)?.[0] ?? 0) - (layersOf(b)?.[0] ?? 0))

  /** One removal at a time: a second click while one is in flight does nothing. */
  async function remove(m: Member) {
    if (inFlight.current) return
    inFlight.current = true
    setRemoving(m.uid)
    try {
      await removeMember(loom.id, m.uid)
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
      return presence[m.machineId]?.state === 'serving' || served(m.uid) > 0
        ? <>Full copy<small>{pct(m.uid)}%</small></>
        : <span className="muted">Full copy</span>
    }
    const r = layersOf(m)
    return r ? <>{rangeText(r)}<small>{gbText((span(r) * model.sizeGB) / model.layers)} GB</small></> : <span className="muted">none</span>
  }

  return (
    <div className="panel-gap">
      {!split
        ? <RequestShare model={model} members={members} you={user.uid} served={served} pct={pct} />
        : (
          <ModelSplit
            model={model} members={members} presence={presence} myMachineId={identity?.machineId ?? null}
            standbys={loom.network === 'internet'}
          />
        )}
      <dl className="stats">
        <div className="kv"><dt>Requests today</dt><dd>{fmt(total)}</dd></div>
        <div className="kv"><dt>{!split ? 'Per machine' : 'Model'}</dt><dd>{gbText(model.sizeGB)} <small>GB</small></dd></div>
      </dl>
      <section>
        <div className="section-head"><h2>Members</h2><span className="hint num">{loom.memberCount} of {loom.cap}</span></div>
        {presenceFeed === 'refused' && (
          <p className="hint presence-note">Can’t read who’s online yet. {owner ? 'Shareloom is fixing this.' : 'This clears once the owner’s Shareloom is open.'}</p>
        )}
        <div className="table-wrap">
          <table className="members">
            <thead>
              <tr>
                <th scope="col">Member</th>
                <th scope="col" className="col-city">City</th>
                <th scope="col">Machine</th>
                <th scope="col">{!split ? 'Requests' : 'Layers'}</th>
                <th scope="col">Status</th>
                {owner && <th scope="col"><span className="sr">Actions</span></th>}
              </tr>
            </thead>
            <tbody>
              {sorted.map((m) => {
                const me = m.uid === user.uid
                const status = memberStatus({
                  loom, presence: presence[m.machineId], known: presenceFeed === 'live', layerCount: model.layers,
                  sharePct: !split && total > 0 ? pct(m.uid) : null, wholeHeld,
                })
                return (
                  <tr key={m.uid} className={me ? 'is-you' : undefined}>
                    <th scope="row">
                      <span className="who">
                        {m.displayName}
                        {me && <span className="you-pill">You</span>}
                        {m.role === 'owner' && <span className="tag tag--owner">Owner</span>}
                      </span>
                    </th>
                    <td className="col-city">{m.city ?? ''}</td>
                    <td>{deviceLabel(m.machine)}</td>
                    <td className="share num">{share(m)}</td>
                    <td><StatusBlock status={status} withSub={TABLE_SUBS.includes(status.kind)} /></td>
                    {owner && (
                      <td className="act">
                        {!me && (
                          <button type="button" className="btn btn--glass btn--xs" disabled={removing !== null} onClick={() => void remove(m)}>
                            Remove{' '}<span className="sr">{m.displayName}</span>
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}

/**
 * Split looms (lan and split internet): which machine holds which layers, from presence. Hatched while a holder isn't
 * serving yet. Only a split internet loom has standbys.
 */
function ModelSplit({ model, members, presence, myMachineId, standbys }: {
  model: CatalogueModel; members: Member[]; presence: Record<string, Presence>; myMachineId: string | null; standbys: boolean
}) {
  const byUid = new Map(members.map((m) => [m.uid, m]))
  const holders = Object.entries(presence).flatMap(([machineId, p]) => {
    const member = byUid.get(p.uid)
    return p.layers && member ? [{ machineId, member, layers: p.layers, serving: p.state === 'serving' }] : []
  }).sort((a, b) => a.layers[0] - b.layers[0])
  const label = `${model.name} layers by machine: ${holders.map((h) => `${h.member.displayName} ${rangeText(h.layers)}`).join(', ')}`

  return (
    <section style={{ '--c': threadVar(model.id) } as CSSProperties}>
      <div className="section-head">
        <div className="label-row">
          <h2>Model split</h2>
          <Hint about="the model split">{`Each machine holds a range of layers. Hatched: not serving yet.${standbys ? ' Standbys keep copies.' : ''}`}</Hint>
        </div>
        <span className="hint num">{model.layers} layers · {machines(holders.length)}</span>
      </div>
      {holders.length > 0 ? (
        <>
          <div className="segs" role="img" aria-label={label}>
            {holders.map((h) => {
              const you = h.machineId === myMachineId
              return (
                <div
                  key={h.machineId}
                  className={['segs__item', you && 'is-you', !h.serving && 'is-pending'].filter(Boolean).join(' ')}
                  style={{ flexGrow: span(h.layers) }}
                >
                  <span className="segs__bar" />
                  <span className="segs__cap"><b>{you ? 'You' : firstName(h.member.displayName)}</b> {rangeText(h.layers)}</span>
                </div>
              )
            })}
          </div>
          <div className="segs-scale" aria-hidden="true"><span>Layer 0</span><span>Layer {model.layers - 1}</span></div>
        </>
      ) : <p className="empty">Starts at about {gbText(model.memoryGB)} GB across the loom.</p>}
    </section>
  )
}

/** Copies looms: every machine holds the whole model, so the bar is each one's share of today's requests. */
function RequestShare({ model, members, you, served, pct }: {
  model: CatalogueModel; members: Member[]; you: string; served: (uid: string) => number; pct: (uid: string) => number
}) {
  const items = members.filter((m) => served(m.uid) > 0).sort((a, b) => served(b.uid) - served(a.uid))
  const label = `${model.name} requests today by machine: ${items.map((m) => `${m.displayName} ${pct(m.uid)}%`).join(', ')}`

  return (
    <section style={{ '--c': threadVar(model.id) } as CSSProperties}>
      <div className="section-head">
        <div className="label-row">
          <h2>Request share</h2>
          <Hint about="the request share">Every machine holds the full model. The loom shares requests between them.</Hint>
        </div>
        <span className="hint num">{machines(items.length)} · today</span>
      </div>
      {items.length > 0 ? (
        <div className="segs" role="img" aria-label={label}>
          {items.map((m) => (
            <div key={m.uid} className={m.uid === you ? 'segs__item is-you' : 'segs__item'} style={{ flexGrow: served(m.uid) }}>
              <span className="segs__bar" />
              <span className="segs__cap"><b>{m.uid === you ? 'You' : firstName(m.displayName)}</b> {pct(m.uid)}%</span>
            </div>
          ))}
        </div>
      ) : <p className="empty">Shares show once requests come in.</p>}
    </section>
  )
}
