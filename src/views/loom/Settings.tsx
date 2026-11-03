// A loom's Settings tab (owners): who can join, handing the loom over and closing it.
import { useRef, useState, type FormEvent } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { threadOf } from '../../components/art'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { closeLoom, transferOwnership, updateLoom } from '../../data/looms'
import type { Loom, LoomDoc, Member } from '../../data/types'
import { announce } from '../common/announce'
import { CapField, clampInt } from '../common/CapField'

type Visibility = LoomDoc['visibility']

const VISIBILITY: SegmentedOption<Visibility>[] = [{ value: 'public', label: 'Public' }, { value: 'private', label: 'Private' }]
const VIS_HINT: Record<Visibility, string> = { public: 'Listed in Discover.', private: 'Joined by ID only.' }

export function Settings({ loom, model, members }: { loom: Loom; model: CatalogueModel; members: Member[] }) {
  return (
    <div className="cols">
      <SettingsForm loom={loom} />
      <div style={{ display: 'grid', gap: 14, minWidth: 0 }}>
        <section className="card form">
          <h2 className="h">Ownership</h2>
          <Transfer loom={loom} members={members} />
        </section>
        <section className="card form">
          <h2 className="h">Close this loom</h2>
          <CloseLoom loom={loom} model={model} />
        </section>
      </div>
    </div>
  )
}

/** Visibility and cap, saved together. The values sent are the ones the rules accept. */
function SettingsForm({ loom }: { loom: Loom }) {
  const [visibility, setVisibility] = useState(loom.visibility)
  const [cap, setCap] = useState(loom.cap)
  const [line, setLine] = useState<{ text: string; warn: boolean } | null>(null)
  const [saving, setSaving] = useState(false)
  const inFlight = useRef(false)
  const minCap = Math.max(2, loom.memberCount)
  const thread = threadOf(loom.modelId)

  /** A change makes the last message stale. */
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    set(v)
    setLine(null)
  }
  const say = (text: string, warn: boolean) => {
    setLine({ text, warn })
    announce(text)
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    if (inFlight.current) return
    // A member joining since the slide can raise the minimum above the amount held here.
    const nextCap = clampInt(cap, minCap, 64)
    setCap(nextCap)
    inFlight.current = true
    setSaving(true)
    try {
      await updateLoom(loom.id, { visibility, cap: nextCap })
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
    <form className={thread === null ? 'card form' : `card form t${thread}`} noValidate onSubmit={(e) => void save(e)}>
      <h2 className="h">Who can join</h2>
      <div className="field">
        <span className="label">Visibility</span>
        <div className="row">
          <Segmented label="Visibility" value={visibility} options={VISIBILITY} onChange={edit(setVisibility)} />
          <span className="hint">{VIS_HINT[visibility]}</span>
        </div>
      </div>
      <CapField idPrefix="settings" value={cap} min={minCap} onChange={edit(setCap)} />
      <p className="hint">Anyone can ask to join, with whatever their machine can give. You see their offer in Requests. If every seat is taken and the loom is still short, raise the cap.</p>
      <div className="row">
        <button className="btn btn--ink" type="submit" disabled={saving}>Save changes</button>
        {/* In the tree when empty, to be announced; the warning class only with text, or its dot shows with nothing beside it. */}
        <span className={line?.warn ? 'hint hint--warn' : 'hint'} role="status">{line?.text}</span>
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
    <>
      <div className="field">
        <label className="label" htmlFor="transfer-to">Transfer to</label>
        <div className="copyf">
          <select
            className="input" id="transfer-to" value={to?.uid ?? ''} disabled={!to}
            onChange={(e) => {
              setPicked(e.target.value)
              setOpen(false)
            }}
          >
            {others.map((m) => <option key={m.uid} value={m.uid}>{m.displayName}</option>)}
          </select>
          <button
            type="button" className="btn btn--line" ref={button} disabled={!to}
            aria-expanded={open} aria-controls="transfer-confirm" onClick={() => setOpen((o) => !o)}
          >
            Transfer
          </button>
        </div>
        {!to && <p className="hint">No other members yet.</p>}
      </div>
      <div className="confirm confirm--plain" id="transfer-confirm" hidden={!open || !to}>
        <span>Make {to?.displayName} the owner? You stay a member.</span>
        <button
          type="button" className="btn btn--line btn--s"
          onClick={() => {
            setOpen(false)
            button.current?.focus()
          }}
        >
          Keep
        </button>
        <button type="button" className="btn btn--ink btn--s" disabled={busy} onClick={() => to && void transfer(to)}>Transfer</button>
      </div>
    </>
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
    <>
      <div>
        <button
          type="button" className="btn btn--danger" ref={button}
          aria-expanded={open} aria-controls="close-confirm" onClick={() => setOpen((o) => !o)}
        >
          Close loom
        </button>
      </div>
      {/* Plain, not the artboard's rose: this sits on a white card, where text is black. */}
      <div className="confirm confirm--plain" id="close-confirm" hidden={!open}>
        <span>Stops {model.name} for all {loom.memberCount} members.</span>
        <button
          type="button" className="btn btn--line btn--s"
          onClick={() => {
            setOpen(false)
            button.current?.focus()
          }}
        >
          Keep
        </button>
        <button type="button" className="btn btn--ink btn--s" disabled={busy} onClick={() => void close()}>Close for everyone</button>
      </div>
    </>
  )
}
