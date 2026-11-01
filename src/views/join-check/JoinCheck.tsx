// The join check: this machine against a loom's minimums, then the way in (request, withdraw) or the reason there is none.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { modelIsHere } from '../../checks/disk'
import { GROUP_TITLES, type CheckGroup, type CheckRow } from '../../checks/evaluate'
import { normaliseLoomId } from '../../checks/loomId'
import { Icon, type IconName } from '../../components/Icon'
import { subscribeLoom } from '../../data/looms'
import { canRequestAgainAt, sendJoinRequest, subscribeMyRequest, withdrawJoinRequest } from '../../data/requests'
import type { JoinRequest, Loom } from '../../data/types'
import { useRoute } from '../../shell/router'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { clip, gbText, whenLabel } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { MembersMeter, ModelChip, NetTag, VisTag } from '../common/parts'
import { href } from '../routes'
import { useCheckRun, type CheckRun, type RowPhase } from './useCheckRun'

type Action = 'send' | 'withdraw'

/** The result under the rows, in the order the steps are tried. */
type Outcome =
  | { kind: 'missing' | 'closed' | 'member' | 'requested' | 'update' | 'no-machine' | 'full' }
  | { kind: 'failed'; failed: CheckRow[]; total: number }
  | { kind: 'unknown'; speedFailed: boolean }
  | { kind: 'declined'; at: Date }
  | { kind: 'ready'; total: number }

const ERRORS: Record<Action, string> = {
  send: 'Couldn’t send the request. Try again.',
  withdraw: 'Couldn’t withdraw the request. Try again.',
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

  function outcome(run: CheckRun | null): Outcome | null {
    if (loom === undefined) return null
    if (loom === null) return { kind: 'missing' }
    if (loom.status === 'closed') return { kind: 'closed' }
    // Nothing until both have answered, so a member or a pending requester never sees `Request to join` flash.
    if (!looms.ready || request === undefined) return null
    if (looms.roleIn(loom.id) !== null || request?.status === 'approved') return { kind: 'member' }
    if (request?.status === 'pending') return { kind: 'requested' }
    if (!run) return { kind: 'update' }
    if (run.running) return null
    const e = run.evaluation
    if (!e) return { kind: 'no-machine' }
    if (e.failed.length > 0) return { kind: 'failed', failed: e.failed, total: e.rows.length }
    if (e.unknown.length > 0) return { kind: 'unknown', speedFailed: e.unknown.some((r) => r.group === 'speed') }
    if (loom.memberCount >= loom.cap) return { kind: 'full' }
    if (againAt !== null && againAt > now) return { kind: 'declined', at: new Date(againAt) }
    return { kind: 'ready', total: e.rows.length }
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

  const send = (run: CheckRun) => {
    if (!loom || !identity || !run.machine || !run.evaluation) return
    const r = { displayName: clip(displayName, 80), nodeId: identity.nodeId, machine: run.machine, checks: run.evaluation.checks }
    void mutate('send', () => sendJoinRequest(loom.id, uid, r), 'Request sent')
  }
  const withdraw = () => {
    if (loom) void mutate('withdraw', () => withdrawJoinRequest(loom.id, uid), 'Request withdrawn')
  }

  const body = (run: CheckRun | null) => {
    const o = outcome(run)
    return (
      <>
        {run && <Checks run={run} who={run.machine?.name ?? probe?.name ?? ''} />}
        <div id="join-result" aria-live="polite">
          {o && loom && (
            <Result
              o={o} loom={loom} model={model} modelHere={modelHere} busy={busy} error={error} focusAfter={focusAfter} onFocused={focused}
              canSend={identity !== null && !!run?.machine}
              onSend={() => run && send(run)} onWithdraw={withdraw}
              onRerun={() => {
                setError(null)
                run?.rerun()
              }}
            />
          )}
          {o?.kind === 'missing' && <Missing />}
        </div>
      </>
    )
  }

  return (
    <>
      <header className="view-head">
        <div>
          <p className="eyebrow">Join a loom</p>
          <div className="title"><h1 tabIndex={-1}>{loom?.name ?? id ?? raw}</h1></div>
        </div>
      </header>
      {loom && model && <Summary loom={loom} model={model} modelHere={modelHere} />}
      {loom?.status === 'open' && model ? <WithRun loom={loom} model={model}>{body}</WithRun> : body(null)}
    </>
  )
}

/** Runs the checks for a loom whose model this app knows, and hands the run to `children`. */
function WithRun({ loom, model, children }: { loom: Loom; model: CatalogueModel; children: (run: CheckRun) => ReactNode }) {
  return children(useCheckRun({ loom, model }))
}

function Summary({ loom, model, modelHere }: { loom: Loom; model: CatalogueModel; modelHere: boolean }) {
  const about = modelHere
    ? `${model.name} is already on this machine, so joining doesn’t download it again.`
    : `A full copy of ${model.name}. Every member downloads the whole model.`
  return (
    <div className="summary-row">
      <span className="card__meta"><ModelChip model={model} /><NetTag loom={loom} /><VisTag visibility={loom.visibility} /></span>
      <dl className="facts">
        <div className="kv"><dt>Owner</dt><dd>{loom.ownerName}</dd></div>
        <div className="kv"><dt>Members</dt><dd><MembersMeter count={loom.memberCount} cap={loom.cap} /></dd></div>
        <div className="kv">
          <dt>Download <Hint about="the download">{about}</Hint></dt>
          <dd className="num">{modelHere ? 'Already here' : `about ${gbText(model.sizeGB)} GB`}</dd>
        </div>
      </dl>
    </div>
  )
}

function Checks({ run, who }: { run: CheckRun; who: string }) {
  const groups: [CheckGroup, CheckRow[]][] = []
  for (const row of run.rows) {
    const last = groups[groups.length - 1]
    if (last?.[0] === row.group) last[1].push(row)
    else groups.push([row.group, [row]])
  }
  return (
    <>
      <div className="section-head checks-head">
        <div className="label-row">
          <h2>This machine vs the minimums</h2>
          <Hint about="the checks">Shareloom tests this machine. Nothing is shared until you join.</Hint>
        </div>
        <span className="hint" id="check-who">{who}</span>
      </div>
      <div className="table-wrap">
        <table className="checks">
          <thead>
            <tr><th scope="col">Check</th><th scope="col">Your machine</th><th scope="col">Loom minimum</th><th scope="col">Result</th></tr>
          </thead>
          {groups.map(([group, rows]) => (
            <tbody key={group}>
              <tr className="group"><th colSpan={4} scope="colgroup">{GROUP_TITLES[group]}</th></tr>
              {rows.map((row) => <Row key={row.id} row={row} phase={run.phases[row.id]} />)}
            </tbody>
          ))}
        </table>
      </div>
    </>
  )
}

function Row({ row, phase }: { row: CheckRow; phase: RowPhase }) {
  const done = phase === 'done'
  return (
    <tr className={done && row.status !== 'unknown' ? `is-${row.status}` : undefined}>
      <th scope="row">{row.label}</th>
      <td>
        {phase === 'waiting' && <span className="waiting">Waiting</span>}
        {phase === 'testing' && <span className="testing"><i className="spin" />Testing…</span>}
        {done && <><b>{row.value}</b>{row.detail && <small>{row.detail}</small>}</>}
      </td>
      <td><b>{row.minimum}</b></td>
      <td className="res-cell">
        {done && row.status === 'pass' && <span className="res res--pass"><Icon name="check" size={16} />Passed</span>}
        {done && row.status === 'fail' && <span className="res res--fail"><Icon name="x" size={16} />{row.gap}</span>}
      </td>
    </tr>
  )
}

const Arrow = () => <span className="arrow"><Icon name="arrow" /></span>

function Missing() {
  return (
    <div className="result result--fail">
      <h2 tabIndex={-1}><Icon name="x" size={20} />No loom with that ID.</h2>
      <div className="result__actions"><a className="btn btn--primary" href={href.discover()}><span>Discover</span><Arrow /></a></div>
    </div>
  )
}

function Result({ o, loom, model, modelHere, canSend, busy, error, focusAfter, onFocused, onSend, onWithdraw, onRerun }: {
  o: Outcome; loom: Loom; model: CatalogueModel | undefined; modelHere: boolean; canSend: boolean; busy: Action | null; error: Action | null
  focusAfter: Action | null; onFocused: () => void; onSend: () => void; onWithdraw: () => void; onRerun: () => void
}) {
  const title = useRef<HTMLHeadingElement>(null)
  const requestButton = useRef<HTMLButtonElement>(null)

  // After a write, the focus moves to the result it leads to, once the request snapshot has landed.
  useEffect(() => {
    if (focusAfter === 'send' && o.kind === 'requested') title.current?.focus()
    else if (focusAfter === 'withdraw' && o.kind !== 'requested') (requestButton.current ?? title.current)?.focus()
    else return
    onFocused()
  }, [focusAfter, o.kind, onFocused])

  const block = (tone: 'pass' | 'fail', icon: IconName, heading: string, sub: ReactNode, actions: ReactNode) => (
    <div className={`result result--${tone}`}>
      <div>
        <h2 tabIndex={-1} ref={title}><Icon name={icon} size={20} />{heading}</h2>
        {sub}
      </div>
      <div className="result__actions">{actions}</div>
    </div>
  )
  const hint = (text: string) => <p className="hint">{text}</p>
  const failed = (action: Action) => error === action && <p className="field-msg">{ERRORS[action]}</p>
  const rerun = (
    <button type="button" className="btn btn--glass btn--sm" onClick={onRerun}><Icon name="refresh" size={15} />Run again</button>
  )
  const discover = (label: string, qualify: boolean) => (
    <a className="btn btn--primary" href={href.discover({ qualify })}><span>{label}</span><Arrow /></a>
  )

  switch (o.kind) {
    case 'missing':
      return null
    case 'closed':
      return block('fail', 'x', 'This loom is closed.', null, discover('Discover', false))
    case 'member':
      return block('pass', 'check', 'You’re in this loom', null,
        <a className="btn btn--primary" href={href.loom(loom.id)}><span>Open loom</span><Arrow /></a>)
    case 'requested':
      return block('pass', 'check', 'Request sent', <>{hint(`${loom.ownerName} approves requests`)}{failed('withdraw')}</>, <>
        <button type="button" className="btn btn--glass btn--sm" disabled={busy !== null} onClick={onWithdraw}>Withdraw request</button>
        <a className="btn btn--dark btn--sm" href={href.myLooms()}>My looms</a>
      </>)
    case 'update':
      return block('fail', 'x', 'Update Shareloom to join this loom.', null, discover('Discover', false))
    case 'no-machine':
      return block('fail', 'x', 'Couldn’t read this machine.', null, rerun)
    case 'failed':
      return block('fail', 'x', `Short on ${o.failed.length} of ${o.total}`, (
        <ul className="shortfalls">
          {o.failed.map((r) => <li key={r.id}><b>{r.label}</b> <span className="gap">{r.gap}</span></li>)}
        </ul>
      ), <>{rerun}{discover('Looms I qualify for', true)}</>)
    case 'unknown':
      return block('fail', 'x', 'Couldn’t finish the checks', o.speedFailed && hint('Couldn’t reach the Shareloom server.'), rerun)
    case 'full':
      return block('fail', 'users', 'Passed, but the loom is full', null, discover('Other looms', true))
    case 'declined':
      return block('fail', 'x', 'Request declined', hint(`You can ask again ${whenLabel(o.at)}.`), rerun)
    case 'ready':
      return block('pass', 'check', `All ${o.total} checks passed`, (
        <>{model && hint(modelHere ? 'Uses the copy already on this machine.' : `Downloads about ${gbText(model.sizeGB)} GB once approved.`)}{failed('send')}</>
      ), <>
        {rerun}
        <button type="button" className="btn btn--primary" ref={requestButton} disabled={!canSend || busy === 'send'} onClick={onSend}>
          <span>Request to join</span><Arrow />
        </button>
      </>)
  }
}
