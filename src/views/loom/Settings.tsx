// A loom's Settings tab (owners): who can join, the minimums, handing the loom over and closing it.
import { useRef, useState, type FormEvent } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { meetsMemoryFloor, memoryFloor } from '../../checks/memory'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { isSplit } from '../../data/layout'
import { closeLoom, transferOwnership, updateLoom } from '../../data/looms'
import type { Loom, LoomDoc, Member, Minimums } from '../../data/types'
import { announce } from '../common/announce'
import { Hint } from '../common/Hint'
import { CapField, clampInt, clampMinimums, MinimumsFields } from '../common/MinimumsFields'

type Visibility = LoomDoc['visibility']

const VISIBILITY: SegmentedOption<Visibility>[] = [{ value: 'public', label: 'Public' }, { value: 'private', label: 'Private' }]
const VIS_HINT: Record<Visibility, string> = { public: 'Listed in Discover.', private: 'Joined by ID only.' }
const DEFAULT_LINE = 'Current members stay, even below new minimums.'

export function Settings({ loom, model, members }: { loom: Loom; model: CatalogueModel; members: Member[] }) {
  return (
    <>
      <SettingsForm loom={loom} model={model} />
      <section className="section settings">
        <h2 className="h2">Ownership</h2>
        <Transfer loom={loom} members={members} />
        <CloseLoom loom={loom} model={model} />
      </section>
    </>
  )
}

/** Visibility, cap and minimums, saved together. The values sent are the ones the rules accept. */
function SettingsForm({ loom, model }: { loom: Loom; model: CatalogueModel }) {
  const [visibility, setVisibility] = useState(loom.visibility)
  const [cap, setCap] = useState(loom.cap)
  const [minimums, setMinimums] = useState(loom.minimums)
  const [line, setLine] = useState<{ text: string; warn: boolean } | null>(null)
  const [saving, setSaving] = useState(false)
  const inFlight = useRef(false)
  const minCap = Math.max(2, loom.memberCount)

  /** A change makes the last message stale. */
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    set(v)
    setLine(null)
  }
  const say = (text: string, warn: boolean) => {
    setLine({ text, warn })
    announce(text)
  }

  const problemOf = (m: Minimums): string | null => {
    if (m.os.length === 0) return 'Pick at least one operating system.'
    if (!isSplit(loom) && !meetsMemoryFloor(m, model.memoryGB)) {
      return `Set the minimum memory to ${memoryFloor(m.gpu, model.memoryGB).gb} GB or more.`
    }
    return null
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    if (inFlight.current) return
    // Enter submits without a blur, so a typed number may still be out of range.
    const nextCap = clampInt(cap, minCap, 64)
    const next = clampMinimums(minimums, loom.network)
    setCap(nextCap)
    setMinimums(next)
    const problem = problemOf(next)
    if (problem) {
      say(problem, true)
      return
    }
    inFlight.current = true
    setSaving(true)
    try {
      await updateLoom(loom.id, { visibility, cap: nextCap, minimums: next })
      say('Saved. Current members stay.', false)
    } catch (err) {
      console.warn('Saving the loom settings failed', err)
      say('Couldn’t save. Try again.', true)
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  return (
    <form className="settings" noValidate onSubmit={(e) => void save(e)}>
      <section>
        <h2 className="h2">Who can join</h2>
        <div className="form-grid">
          <div className="field">
            <span className="label">Visibility</span>
            <div className="inline-row">
              <Segmented label="Visibility" className="seg--inset" value={visibility} options={VISIBILITY} onChange={edit(setVisibility)} />
              <span className="hint">{VIS_HINT[visibility]}</span>
            </div>
          </div>
          <CapField idPrefix="settings" value={cap} min={minCap} onChange={edit(setCap)} />
        </div>
      </section>
      <section className="section">
        <div className="label-row"><h2 className="h2">Minimums</h2><Hint about="minimums">Checked before anyone joins.</Hint></div>
        <div className="form-grid">
          <MinimumsFields idPrefix="settings" network={loom.network} value={minimums} onChange={edit(setMinimums)} />
        </div>
      </section>
      <div className="form-actions section">
        <button className="btn btn--dark btn--sm" type="submit" disabled={saving}>Save changes</button>
        <span className={line?.warn ? 'hint is-warn' : 'hint'} role="status">{line?.text ?? DEFAULT_LINE}</span>
      </div>
    </form>
  )
}

/** Hands the loom to another member at once, behind an inline confirm. The owner stays a member. */
function Transfer({ loom, members }: { loom: Loom; members: Member[] }) {
  const others = members.filter((m) => m.uid !== loom.ownerUid)
  const [picked, setPicked] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const button = useRef<HTMLButtonElement>(null)
  const to = others.find((m) => m.uid === picked) ?? others[0]

  async function transfer(m: Member) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      await transferOwnership(loom.id, m.uid)
      setOpen(false)
      announce(`${m.displayName} owns the loom now`)
    } catch (e) {
      console.warn('Transferring the loom failed', e)
      announce('Couldn’t transfer the loom. Try again.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <div className="field">
      <label htmlFor="transfer-to">Transfer to</label>
      <div className="inline-row">
        <select
          className="input input--sm" id="transfer-to" value={to?.uid ?? ''} disabled={!to}
          onChange={(e) => {
            setPicked(e.target.value)
            setOpen(false)
          }}
        >
          {others.map((m) => <option key={m.uid} value={m.uid}>{m.displayName}</option>)}
        </select>
        <button
          type="button" className="btn btn--glass btn--sm" ref={button} disabled={!to}
          aria-expanded={open} aria-controls="transfer-confirm" onClick={() => setOpen((o) => !o)}
        >
          Transfer
        </button>
      </div>
      {!to && <p className="hint">No other members yet.</p>}
      <div className="confirm" id="transfer-confirm" hidden={!open || !to}>
        <span>Make {to?.displayName} the owner? You stay a member.</span>
        <button
          type="button" className="btn btn--glass btn--xs"
          onClick={() => {
            setOpen(false)
            button.current?.focus()
          }}
        >
          Keep
        </button>
        <button type="button" className="btn btn--dark btn--xs" disabled={busy} onClick={() => to && void transfer(to)}>Transfer</button>
      </div>
    </div>
  )
}

/** Closes the loom for everyone, behind the mockup's inline confirm. */
function CloseLoom({ loom, model }: { loom: Loom; model: CatalogueModel }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const button = useRef<HTMLButtonElement>(null)

  async function close() {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      await closeLoom(loom.id)
      setOpen(false)
      announce('Loom closed')
    } catch (e) {
      console.warn('Closing the loom failed', e)
      announce('Couldn’t close the loom. Try again.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <div className="section">
      <button
        type="button" className="btn btn--glass btn--sm btn--danger" ref={button}
        aria-expanded={open} aria-controls="close-confirm" onClick={() => setOpen((o) => !o)}
      >
        Close loom
      </button>
      <div className="confirm" id="close-confirm" hidden={!open}>
        <span>Stops {model.name} for all {loom.memberCount} members.</span>
        <button
          type="button" className="btn btn--glass btn--xs"
          onClick={() => {
            setOpen(false)
            button.current?.focus()
          }}
        >
          Keep
        </button>
        <button type="button" className="btn btn--dark btn--xs" disabled={busy} onClick={() => void close()}>Close for everyone</button>
      </div>
    </div>
  )
}
