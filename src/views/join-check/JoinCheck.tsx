// The join check: a test of this machine, then the way in (request, withdraw) or the reason there is none.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { modelIsHere, modelOnDiskGB } from '../../checks/disk'
import { evaluateFit, type FitEvaluation, type FitGroup, type FitRow } from '../../checks/fit'
import { computeName, diskNeedGB, freeGB, maxGiveForDisk, memoryBounds, seatsNote, suggestGive, type GiveWhy } from '../../checks/give'
import { normaliseLoomId } from '../../checks/loomId'
import { gte, tenths } from '../../checks/memory'
import { artFor, threadOf } from '../../components/art'
import { Go } from '../../components/Go'
import { Icon, type IconName } from '../../components/Icon'
import { MChip } from '../../components/MChip'
import { Page } from '../../components/Page'
import { Pill } from '../../components/Pill'
import { Seats } from '../../components/Seats'
import { Segs } from '../../components/Segs'
import { givenTotalGB, subscribeLoom } from '../../data/looms'
import { canRequestAgainAt, sendJoinRequest, subscribeMyRequest, withdrawJoinRequest } from '../../data/requests'
import type { CheckId, JoinRequest, Loom, MachineSnapshot } from '../../data/types'
import type { ModelFile, ProbeResult } from '../../ipc/commands'
import { useRoute } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { clip, gbText, osName, whenLabel } from '../common/format'
import { GiveFields } from '../common/GiveFields'
import { Hint } from '../common/Hint'
import { useLooms, type MyLoom } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { netLabel } from '../common/parts'
import { usedHereGB } from '../common/runtimeLooms'
import { href } from '../routes'
import { Dial, type DialProps } from './Dial'
import { useCheckRun, type CheckRun, type RowPhase } from './useCheckRun'

type Action = 'send' | 'withdraw'
type Blocked = 'network' | 'copy' | 'limit' | 'disk'

/** The stage after loading, in the order the steps are tried. */
type Outcome =
  | { kind: 'missing' | 'closed' | 'member' | 'update' | 'testing' | 'no-machine' | 'unsure' | 'full' }
  | { kind: 'requested'; request: JoinRequest }
  | { kind: 'blocked'; why: Blocked; failed: FitRow[]; limitGB: number }
  | { kind: 'declined'; at: Date }
  | { kind: 'choosing'; choice: Choice }

/** What's on offer right now, and the check at that amount. */
interface Choice {
  machine: MachineSnapshot
  offer: { memoryGB: number; computePct: number }
  evaluation: FitEvaluation
  diskRoomGB: number                                 // the most the disk holds on split internet, 0 when it can't hold the file
  otherLoomsGB: number
  suggestion: { gb: number; text: string }
}

const DEFAULT_COMPUTE_PCT = 80

const SUGGESTED_BECAUSE: Record<GiveWhy, string> = {
  free: 'what’s free here',
  gap: 'what the loom still needs',
  fair: 'an equal share',
  top: 'all this machine can give',
  floor: 'the least you can give',
}

const GIVE_Q = 'Your choice, before you join. Looms on this machine share up to 80% of RAM, and Macs stop at what the GPU can use. It can’t change once you’re in. To change it, leave and ask to join again.'

const ERRORS: Record<Action, string> = {
  send: 'Couldn’t send the request. Try again.',
  withdraw: 'Couldn’t withdraw the request. Try again.',
}

const GROUP_TITLES: [FitGroup, string][] = [
  ['fit', 'Has to fit'],
  ['hardware', 'Hardware, for the owner to see'],
  ['speed', 'Internet speed, for the owner to see'],
]

const DIAL_LABELS: Record<CheckId, string> = {
  'same-network': 'Network', cpu: 'CPU', gpu: 'GPU', ram: 'RAM', 'whole-model': 'Whole model', os: 'System', disk: 'Disk',
  down: 'Download', up: 'Upload', latency: 'Latency',
}

/**
 * Why this machine can't join, the first that applies: more of anything else wouldn't help with the ones before it.
 * Only a limit under 1 GB has no row: it's what the slider would refuse, and a copy that won't fit has said so already.
 */
function blockedBy(e: FitEvaluation, probe: ProbeResult | null, model: CatalogueModel): Blocked | null {
  const failed = (id: CheckId) => e.failed.some((r) => r.id === id)
  if (failed('same-network')) return 'network'
  if (failed('whole-model')) return 'copy'
  if (probe && !memoryBounds({ limitGB: probe.usableModelMemoryGB, memoryGB: model.memoryGB }).ok) return 'limit'
  return e.failed.length > 0 ? 'disk' : null
}

/** The amounts on the form, starting at the suggestion, and the fit rows at them. A pick past what the machine can use now is cut to it. */
function choiceFor(a: {
  loom: Loom; model: CatalogueModel; machine: MachineSnapshot; mine: MyLoom[]; diskUsage: ModelFile[]; pickedGB: number | null; computePct: number
}): Choice {
  const { loom, model, machine } = a
  const limitGB = machine.usableModelMemoryGB
  const onDiskGB = modelOnDiskGB(a.diskUsage, model)
  const otherLoomsGB = usedHereGB(a.mine, machine.machineId)
  const { max, stops } = memoryBounds({ limitGB, memoryGB: model.memoryGB })
  const diskRoomGB = maxGiveForDisk({ freeDiskGB: machine.freeDiskGB, onDiskGB, sizeGB: model.sizeGB })
  // A disk that holds the top amount limits nothing: past the file's own size the cache stops growing, which the room above doesn't know.
  const diskHoldsTop = gte(machine.freeDiskGB + onDiskGB, diskNeedGB({ network: loom.network, layout: loom.layout, sizeGB: model.sizeGB }, max))
  const { gb, why } = suggestGive({
    memoryGB: model.memoryGB, peersGB: givenTotalGB(loom), machines: loom.cap, freeGB: freeGB(limitGB, otherLoomsGB),
    topGB: diskHoldsTop ? max : stops.findLast((stop) => gte(diskRoomGB, stop)) ?? stops[0],
  })
  const giveGB = loom.layout === 'copies' ? model.memoryGB : Math.min(a.pickedGB ?? gb, max)
  return {
    machine, diskRoomGB, otherLoomsGB,
    offer: { memoryGB: giveGB, computePct: a.computePct },
    // `sameNetwork` holds: `choosing` is past the block.
    evaluation: evaluateFit({
      network: loom.network, layout: loom.layout, model, machine, modelOnDiskGB: onDiskGB, sameNetwork: true,
      speedError: loom.network === 'internet' && machine.speed === null, giveGB,
    }),
    suggestion: { gb, text: `Suggested: ${gbText(gb)} GB, ${SUGGESTED_BECAUSE[why]}` },
  }
}

export function JoinCheck() {
  const raw = useRoute().args[0] ?? ''
  return <JoinCheckFor key={raw} id={normaliseLoomId(raw)} raw={raw} />
}

/** One loom ID: a new ID starts from nothing, with its own listeners and run. */
function JoinCheckFor({ id, raw }: { id: string | null; raw: string }) {
  const { user, displayName } = useSession()
  const uid = user.uid
  const looms = useLooms()
  const { identity, probe } = useMachine()
  const [loom, setLoom] = useState<Loom | null | undefined>(id ? undefined : null)
  const [request, setRequest] = useState<JoinRequest | null | undefined>(id ? undefined : null)
  const [busy, setBusy] = useState<Action | null>(null)
  const [error, setError] = useState<Action | null>(null)
  const inFlight = useRef(false)
  const [focusAfter, setFocusAfter] = useState<Action | null>(null)   // the write whose result takes the focus
  const focused = useCallback(() => setFocusAfter(null), [])
  const [now, setNow] = useState(Date.now)
  const [pickedGB, setPickedGB] = useState<number | null>(null)   // null: still at the suggestion
  const [computePct, setComputePct] = useState(DEFAULT_COMPUTE_PCT)

  useEffect(() => {
    if (!id) return
    return subscribeLoom(id, setLoom, {
      onError: (e) => {
        console.warn('Loading the loom failed', e)
        setLoom(null)
      },
    })
  }, [id])
  useEffect(() => {
    if (!id) return
    return subscribeMyRequest(id, uid, setRequest, {
      onError: (e) => {
        console.warn('Loading my request failed', e)
        setRequest(null)
      },
    })
  }, [id, uid])

  // A declined request may be sent again 24 h after the decision: move `now` past that moment when it comes.
  const againAt = canRequestAgainAt(request ?? null)?.getTime() ?? null
  useEffect(() => {
    if (againAt === null || againAt <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, againAt - Date.now()))
    return () => clearTimeout(timer)
  }, [againAt, now])

  const model = loom ? modelById(loom.modelId) : undefined
  const modelHere = model !== undefined && modelIsHere(looms.diskUsage, model.id)
  // Nothing until both have answered, so a member or a pending requester never sees `Request to join` flash or runs a test.
  const settled = looms.ready && request !== undefined
  const member = !!loom && (looms.roleIn(loom.id) !== null || request?.status === 'approved')
  const sent = request?.status === 'pending'
  const enabled = loom?.status === 'open' && model !== undefined && settled && !member && !sent
  const run = useCheckRun({ loom, model, enabled })

  function outcome(): Outcome | null {
    if (loom === undefined) return null
    if (loom === null) return { kind: 'missing' }
    if (loom.status === 'closed') return { kind: 'closed' }
    if (!settled) return null
    if (member) return { kind: 'member' }
    if (request?.status === 'pending') return { kind: 'requested', request }
    if (!model) return { kind: 'update' }
    if (run.running) return { kind: 'testing' }
    const e = run.evaluation
    if (!e) return { kind: 'no-machine' }
    const why = blockedBy(e, run.probe, model)
    if (why) return { kind: 'blocked', why, failed: e.failed, limitGB: run.probe?.usableModelMemoryGB ?? 0 }
    if (e.unknown.length > 0) return { kind: 'unsure' }
    if (loom.memberCount >= loom.cap) return { kind: 'full' }
    if (againAt !== null && againAt > now) return { kind: 'declined', at: new Date(againAt) }
    // The snapshot waits for the app's version, even with the evaluation in: nothing to send yet.
    if (!run.machine) return { kind: 'testing' }
    return { kind: 'choosing', choice: choiceFor({ loom, model, machine: run.machine, mine: looms.mine, diskUsage: looms.diskUsage, pickedGB, computePct }) }
  }

  /** One write at a time: a second click while one is in flight does nothing. */
  async function mutate(action: Action, write: () => Promise<void>, done: string) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(action)
    setError(null)
    try {
      await write()
      setFocusAfter(action)
      announce(done)
    } catch (e) {
      console.warn(`${done}: the write failed`, e)
      setError(action)
    } finally {
      inFlight.current = false
      setBusy(null)
    }
  }

  const o = outcome()
  const choice = o?.kind === 'choosing' ? o.choice : null
  // Every other stage reads at the 1 GB floor: only `choosing` has an amount.
  const rows = choice?.evaluation.rows ?? run.rows

  const send = () => {
    if (!loom || !identity || !choice) return
    const r = { displayName: clip(displayName, 80), nodeId: identity.nodeId, machine: choice.machine, checks: choice.evaluation.checks, offer: choice.offer }
    void mutate('send', () => sendJoinRequest(loom.id, uid, r), 'Request sent')
  }
  const withdraw = () => {
    if (loom) void mutate('withdraw', () => withdrawJoinRequest(loom.id, uid), 'Request withdrawn')
  }

  return (
    <Page
      art={model ? artFor(model.id) : 'all'} modelId={model?.id} eyebrow="Join a loom" title={loom?.name ?? id ?? raw} titleSize="m"
      chips={loom && model && <Chips loom={loom} model={model} />}
      side={loom && model && <Facts loom={loom} model={model} modelHere={modelHere} />}
      foot={enabled && <Dials rows={rows} run={run} />}
    >
      {/* Outside the live region: a slider says its own value, and the note under it shouldn't repeat on every step. */}
      {choice && loom && model && (
        <GiveFields
          layout={loom.layout} model={model} machine={choice.machine} limitGB={choice.machine.usableModelMemoryGB} otherLoomsGB={choice.otherLoomsGB}
          memoryGB={choice.offer.memoryGB} computePct={computePct} suggestion={choice.suggestion} thread={threadOf(model.id)} hintQ={GIVE_Q}
          onMemory={setPickedGB} onCompute={setComputePct}
        >
          {loom.layout === 'split' && <LoomWithYou loom={loom} model={model} giveGB={choice.offer.memoryGB} />}
        </GiveFields>
      )}
      <div id="join-result" aria-live="polite">
        {o?.kind === 'testing' && model && <Reading model={model} />}
        {o && o.kind !== 'testing' && loom && (
          <Result
            o={o} loom={loom} model={model} modelHere={modelHere} busy={busy} error={error} focusAfter={focusAfter} onFocused={focused}
            canSend={identity !== null}
            onSend={send} onWithdraw={withdraw}
            onRerun={() => {
              setError(null)
              run.rerun()
            }}
          />
        )}
        {o?.kind === 'missing' && <Missing />}
      </div>
      {enabled && <Checks rows={rows} run={run} who={run.probe?.name ?? probe?.name ?? ''} />}
    </Page>
  )
}

function Chips({ loom, model }: { loom: Loom; model: CatalogueModel }) {
  return (
    <>
      <MChip model={model} dark />
      <span className="tag tag--dark"><Icon name={loom.network === 'internet' ? 'cloud' : 'lan'} size={13} />{netLabel(loom, true)}</span>
      {loom.visibility === 'private'
        ? <span className="tag tag--dark"><Icon name="lock" size={13} />Private</span>
        : <span className="tag tag--dark"><Icon name="globe" size={13} />Public</span>}
    </>
  )
}

function Facts({ loom, model, modelHere }: { loom: Loom; model: CatalogueModel; modelHere: boolean }) {
  const whole = loom.layout === 'split'
    ? `The whole ${model.name} file. Your machine holds the part you give.`
    : `A full copy of ${model.name}. Every member downloads the whole model.`
  return (
    <dl className="gl" style={{ display: 'grid', gridTemplateColumns: 'auto auto auto', gap: '8px 24px', padding: '14px 18px', alignSelf: 'end' }}>
      <div><dt className="hint">Owner</dt><dd style={{ fontWeight: 600 }}>{loom.ownerName}</dd></div>
      <div>
        <dt className="hint">Members</dt>
        <dd style={{ display: 'grid', gap: 5 }}><b className="num">{loom.memberCount} / {loom.cap}</b><Seats count={loom.memberCount} cap={loom.cap} dark /></dd>
      </div>
      <div>
        <dt className="hint">Download <Hint about="the download">{modelHere ? `${model.name} is already on this machine, so joining doesn’t download it again.` : whole}</Hint></dt>
        <dd className="num" style={{ fontWeight: 600 }}>{modelHere ? 'Already here' : `about ${gbText(model.sizeGB)} GB`}</dd>
      </div>
    </dl>
  )
}

/** "1834.2" is too wide for a dial's face, and a number that size doesn't need its tenth. */
const dialNumber = (text: string) => (Number(text) >= 100 ? String(Math.round(Number(text))) : text)

/** The OS as a dial says it: "macOS 26.6.2 Tahoe" is 26.6 of macOS. The probe's label names the OS; a bare version takes the family. */
function osReading(label: string, probe: ProbeResult | null): Pick<DialProps, 'value' | 'unit'> {
  const words = label.split(' ')
  const version = words.find((w) => /^\d/.test(w))
  if (!version) return { value: words[0], unit: words.slice(1).join(' ') || undefined }
  return {
    value: version.split('.').slice(0, 2).join('.'),
    unit: words.find((w) => !/^\d/.test(w)) ?? (probe ? osName(probe.os) : undefined),
  }
}

/** A row's value, split into the dial's number and what it counts. */
function reading(row: FitRow, probe: ProbeResult | null): Pick<DialProps, 'value' | 'unit'> {
  if (row.id === 'same-network') {
    if (row.status === 'pass') return { value: 'OK', unit: 'same' }
    if (row.status === 'fail') return { value: 'No', unit: 'not here' }
    return { value: '–', unit: row.value }
  }
  if (row.status === 'untested') return { value: '–', unit: row.value }
  if (row.id === 'os') return osReading(row.value, probe)
  const [value, ...unit] = row.value.split(' ')
  return { value: dialNumber(value), unit: unit.join(' ') || undefined }
}

function dialFor(row: FitRow, phase: RowPhase, probe: ProbeResult | null): DialProps {
  const label = DIAL_LABELS[row.id]
  if (phase === 'waiting') return { label, value: '–', unit: 'waiting', state: 'wait' }
  if (phase === 'testing') {
    // The probe has answered for these while the row still runs its minimum time. A scan or a speed test has no value yet.
    const known = probe !== null && row.id !== 'same-network' && row.group !== 'speed'
    return { label, ...(known ? reading(row, probe) : { value: '–', unit: 'testing' }), state: 'test' }
  }
  const state = row.status === 'pass' ? 'pass' : row.status === 'fail' ? 'fail' : 'neutral'
  return { label, ...reading(row, probe), state }
}

function Dials({ rows, run }: { rows: FitRow[]; run: CheckRun }) {
  return (
    <ul className="dials" aria-label="This machine at a glance">
      {rows.map((row) => <Dial key={row.id} {...dialFor(row, run.phases[row.id], run.probe)} />)}
    </ul>
  )
}

/** What the sheet starts with while the test runs: the amounts come once it's done. */
function Reading({ model }: { model: CatalogueModel }) {
  const thread = threadOf(model.id)
  return (
    <section className={thread === null ? 'card' : `card t${thread}`}>
      <div className="chead" style={{ margin: 0 }}>
        <h2 className="h">What you give</h2>
        <span className="testing"><i className="spin" />Reading this machine…</span>
      </div>
      <p className="hint" style={{ marginTop: 8 }}>You choose the memory and GPU once the test is done.</p>
    </section>
  )
}

/** The total so far, not who gave it: a person who isn't in the loom can't read its members. */
function LoomWithYou({ loom, model, giveGB }: { loom: Loom; model: CatalogueModel; giveGB: number }) {
  const peersGB = givenTotalGB(loom)
  const need = model.memoryGB
  const left = Math.max(0, tenths(need - peersGB - giveGB))
  const thread = threadOf(model.id) ?? undefined
  const said = (what: string, gb: number) => (tenths(gb) > 0 ? [`${what} ${gbText(gb)} GB`] : [])
  return (
    <div style={{ display: 'grid', gap: 10, paddingTop: 16, borderTop: '1px solid var(--line)' }}>
      <div className="rulerf__top">
        <h3 className="h h--s">The loom with you</h3>
        <span className="num" style={{ fontWeight: 600 }}>{gbText(peersGB + giveGB)} of {gbText(need)} GB</span>
      </div>
      <Segs
        ariaLabel={[...said('Given so far', peersGB), ...said('you', giveGB), ...said('still needed', left)].join(', ')}
        items={[
          { key: 'given', label: 'Given so far', gb: peersGB, kind: 'peer', dim: true, thread },
          { key: 'you', label: 'You', gb: giveGB, kind: 'you', thread },
          { key: 'left', label: 'Still needed', gb: left, kind: 'free' },
        ]}
      />
      <p className="hint">
        {gte(peersGB, need)
          ? `${loom.name} has ${gbText(peersGB)} of ${gbText(need)} GB. You stand by and step in when a machine drops out.`
          : seatsNote({ cap: loom.cap, memberCount: loom.memberCount, memoryGB: need, peersGB, giveGB })}
      </p>
    </div>
  )
}

function Checks({ rows: all, run, who }: { rows: FitRow[]; run: CheckRun; who: string }) {
  return (
    <section className="card">
      <div className="chead">
        <div className="chead__t">
          <h2 className="h">This machine</h2>
          <Hint about="the test">Shareloom tests this machine. Nothing is shared until you join. The owner sees these numbers with your request.</Hint>
        </div>
        <span className="hint" id="check-who">{who}</span>
      </div>
      <div className="tblw">
        <table className="tbl">
          <thead>
            <tr><th scope="col">What</th><th scope="col">Your machine</th><th scope="col">Result</th></tr>
          </thead>
          {GROUP_TITLES.map(([group, title]) => {
            const rows = all.filter((r) => r.group === group)
            return rows.length > 0 && (
              <tbody key={group}>
                <tr className="group"><th colSpan={3} scope="colgroup">{title}</th></tr>
                {rows.map((row) => <Row key={row.id} row={row} phase={run.phases[row.id]} />)}
              </tbody>
            )
          })}
        </table>
      </div>
    </section>
  )
}

function Row({ row, phase }: { row: FitRow; phase: RowPhase }) {
  const done = phase === 'done'
  return (
    <tr className={done && row.status === 'fail' ? 'is-fail' : undefined}>
      <th scope="row"><b>{row.label}</b></th>
      <td>
        {phase === 'waiting' && <span className="waiting">Waiting</span>}
        {phase === 'testing' && <span className="testing"><i className="spin" />Testing…</span>}
        {done && <b>{row.value}</b>}
        {/* The disk's need is the loom's, so it reads from the start. Other rows' details are about this machine. */}
        {(done || row.id === 'disk') && row.detail && <small>{row.detail}</small>}
      </td>
      <td>{done && <RowResult row={row} />}</td>
    </tr>
  )
}

function RowResult({ row }: { row: FitRow }) {
  switch (row.status) {
    case 'pass':
      return <span className="res res--pass"><Icon name="check" size={16} bold />{row.id === 'same-network' ? 'Passed' : 'Fits'}</span>
    case 'fail':
      return <span className="res res--fail"><Icon name="x" size={16} bold />{row.gap}</span>
    case 'measured':
      return <span className="muted">Measured</span>
    default:
      return null
  }
}

function Missing() {
  return (
    <div className="result result--fail">
      <h2 tabIndex={-1}><Icon name="x" size={24} bold />No loom with that ID.</h2>
      <div className="result__act"><Go href={href.discover()}>Discover</Go></div>
    </div>
  )
}

function Result({ o, loom, model, modelHere, canSend, busy, error, focusAfter, onFocused, onSend, onWithdraw, onRerun }: {
  o: Exclude<Outcome, { kind: 'testing' }>; loom: Loom; model: CatalogueModel | undefined; modelHere: boolean; canSend: boolean; busy: Action | null; error: Action | null
  focusAfter: Action | null; onFocused: () => void; onSend: () => void; onWithdraw: () => void; onRerun: () => void
}) {
  const title = useRef<HTMLHeadingElement>(null)
  const requestButton = useRef<HTMLButtonElement>(null)

  // After a write, the focus moves to the result it leads to, once the request snapshot has landed.
  useEffect(() => {
    if (focusAfter === 'send' && o.kind === 'requested') title.current?.focus()
    else if (focusAfter === 'withdraw' && o.kind !== 'requested') {
      // A disabled button can't take the focus: a disk short at the amount leaves it on the heading.
      const button = requestButton.current
      ;(button && !button.disabled ? button : title.current)?.focus()
    } else return
    onFocused()
  }, [focusAfter, o.kind, onFocused])

  const block = (tone: 'pass' | 'fail', icon: IconName, heading: string, sub: ReactNode, actions: ReactNode) => (
    <div className={tone === 'pass' ? 'result result--pass on-dark' : 'result result--fail'}>
      <div>
        <h2 tabIndex={-1} ref={title}><Icon name={icon} size={24} bold />{heading}</h2>
        {sub}
      </div>
      <div className="result__act">{actions}</div>
    </div>
  )
  const hint = (text: string) => <p className="hint" style={{ marginTop: 6 }}>{text}</p>
  const failed = (action: Action) => error === action && <p className="hint hint--warn" style={{ marginTop: 6 }}>{ERRORS[action]}</p>
  const rerun = (tone: 'pass' | 'fail') => (
    <button type="button" className={tone === 'pass' ? 'btn btn--glass' : 'btn btn--line'} onClick={onRerun}><Icon name="refresh" size={15} />Run again</button>
  )
  const canJoin = <Go href={href.discover({ need: true })}>Looms this machine can join</Go>
  const discover = <Go href={href.discover()}>Discover</Go>

  switch (o.kind) {
    case 'missing':
      return null
    case 'closed':
      return block('fail', 'x', 'This loom is closed.', null, discover)
    case 'member':
      return block('pass', 'check', 'You’re in this loom', null, <Go href={href.loom(loom.id)}>Open loom</Go>)
    case 'requested': {
      const { offer, machine } = o.request
      const thread = model ? threadOf(model.id) : null
      return (
        <section className={thread === null ? 'card form' : `card form t${thread}`}>
          <div className="chead" style={{ margin: 0 }}>
            <h2 className="h h--s" tabIndex={-1} ref={title}>Request sent</h2>
            <div className="row">
              {model && <MChip model={model} />}
              <span className="tag">{netLabel(loom, true)}</span>
            </div>
          </div>
          <div className="cfg__grid">
            <div className="field">
              {offer && (
                <div className="rulerf__top">
                  <span className="label">You offered</span>
                  <span className="rulerf__v">{gbText(offer.memoryGB)} GB, {offer.computePct}% of the {computeName(machine)}</span>
                </div>
              )}
              <p className="hint">
                {offer
                  ? `${loom.layout === 'copies' && model ? `A full copy of ${model.name}. ` : ''}${loom.ownerName} sees this with your request.`
                  : `${loom.ownerName} approves requests`}
              </p>
              <div className="row row--between">
                <Pill kind="sent">Waiting for approval</Pill>
                <button type="button" className="btn btn--line btn--s" disabled={busy !== null} onClick={onWithdraw}>Withdraw</button>
              </div>
              {failed('withdraw')}
              {offer && <p className="hint">To change it, withdraw and ask again. It can’t change once you’re in.</p>}
            </div>
          </div>
        </section>
      )
    }
    case 'update':
      return block('fail', 'x', 'Update Shareloom to join this loom.', null, discover)
    case 'no-machine':
      return block('fail', 'x', 'Couldn’t read this machine.', null, rerun('fail'))
    case 'blocked': {
      const sub = (
        <>
          {o.failed.length > 0 && (
            <ul className="shorts">
              {o.failed.map((r) => <li key={r.id}><b>{r.label}</b> <span>{r.gap}</span></li>)}
            </ul>
          )}
          {o.why === 'copy' && hint('This loom keeps the whole model on each machine. In a Split loom you could give what you have.')}
          {o.why === 'limit' && hint(`Looms can use ${gbText(o.limitGB)} GB here, and every member gives at least 1 GB.`)}
        </>
      )
      const heading = {
        network: 'This loom isn’t on your network', copy: 'A full copy won’t fit here', limit: 'This machine can’t give 1 GB', disk: 'Not enough disk here',
      }[o.why]
      return block('fail', 'x', heading, sub, <>{rerun('fail')}{canJoin}</>)
    }
    case 'unsure':
      return block('fail', 'x', 'Couldn’t finish the checks', null, rerun('fail'))
    case 'full':
      return block('fail', 'users', 'Passed, but the loom is full', null, <Go href={href.discover({ need: true })}>Other looms</Go>)
    case 'declined':
      return block('fail', 'x', 'Request declined', hint(`You can ask again ${whenLabel(o.at)}.`), rerun('fail'))
    case 'choosing': {
      const { offer, machine, evaluation, diskRoomGB } = o.choice
      const short = evaluation.failed.find((r) => r.id === 'disk')
      const download = model && !modelHere ? `Downloads about ${gbText(model.sizeGB)} GB once approved. ` : ''
      return block('pass', short ? 'x' : 'check', `You give ${gbText(offer.memoryGB)} GB and ${offer.computePct}% of the ${computeName(machine)}`, (
        <>
          {hint(`${download}${loom.ownerName} sees what you offer.`)}
          {short && (
            <p className="hint hint--warn" style={{ marginTop: 6 }}>
              Disk is {short.gap} at this amount.{gte(diskRoomGB, 1) && ` Give ${gbText(diskRoomGB)} GB or less.`}
            </p>
          )}
          {failed('send')}
        </>
      ), <>
        {rerun('pass')}
        <button type="button" className="go go--big" ref={requestButton} disabled={!canSend || busy === 'send' || !!short} onClick={onSend}>
          <Icon name="chevron" size={34} bold />Request to join
        </button>
      </>)
    }
  }
}
