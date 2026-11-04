// Create a loom: the form, a live preview card with its capacity, and the new loom's ID once created.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { catalogue, modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { modelIsHere, modelOnDiskGB } from '../../checks/disk'
import type { CardView } from '../../checks/fit'
import { diskNeedGB, fairShareGB, fullCopyFits, memoryBounds } from '../../checks/give'
import { tenths } from '../../checks/memory'
import { artFor, artUrl, threadOf } from '../../components/art'
import { DotNumeral } from '../../components/DotNumeral'
import { Icon } from '../../components/Icon'
import { Page } from '../../components/Page'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { createLoom, type NewLoom } from '../../data/looms'
import type { Layout, LoomDoc, MachineSnapshot, NetworkMode } from '../../data/types'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { CapField, clampInt } from '../common/CapField'
import { CopyButton } from '../common/CopyButton'
import { clip, gbText } from '../common/format'
import { GiveFields } from '../common/GiveFields'
import { Hint } from '../common/Hint'
import { LoomCard } from '../common/LoomCard'
import { useLooms } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { usedHereGB } from '../common/runtimeLooms'
import { href } from '../routes'
import { Capacity } from './Capacity'

type Visibility = LoomDoc['visibility']
/** `giveGB`: null follows the fair share; a model change resets it. */
type Draft = NewLoom & { giveGB: number | null; computePct: number }
interface Created { id: string; name: string; network: NetworkMode; layout: Layout; visibility: Visibility; model: CatalogueModel; giveGB: number }

const DEFAULT_COMPUTE_PCT = 80
const newDraft = (): Draft => ({
  name: '', description: '', modelId: catalogue[0].id, network: 'internet', layout: 'split', visibility: 'public', cap: 8,
  giveGB: null, computePct: DEFAULT_COMPUTE_PCT,
})

const NET_OPTIONS: SegmentedOption<NetworkMode>[] = [{ value: 'lan', label: 'Local network' }, { value: 'internet', label: 'Internet' }]
const LAYOUT_OPTIONS: SegmentedOption<Layout>[] = [{ value: 'copies', label: 'Copies' }, { value: 'split', label: 'Split' }]
const VIS_OPTIONS: SegmentedOption<Visibility>[] = [{ value: 'public', label: 'Public' }, { value: 'private', label: 'Private' }]
const NET_HINT: Record<NetworkMode, string> = { lan: 'Same network only.', internet: 'Join from anywhere.' }
const LAYOUT_HINT: Record<Layout, string> = { copies: 'A full copy on every machine.', split: 'Each machine holds the part it gives.' }
const NET_TIP: Record<NetworkMode, string> = {
  lan: 'Only machines on the same local network can join. The model is split across machines, so it can be bigger than any one of them. Never leaves the network.',
  internet: 'Machines join from anywhere. Layout sets how they hold the model.',
}
const VIS_HINT: Record<Visibility, string> = { public: 'Listed in Discover.', private: 'Joined by ID only.' }
const PREVIEW_STATE: CardView = { kind: 'fits', text: 'Each machine sees what it can give', action: 'join' }
const GIVE_Q = 'There are no minimums. You choose, then each member chooses before they join. It can’t change after you create the loom.'

const previewLabel = (d: Draft) =>
  d.visibility === 'private' ? 'Preview, as seen with the ID' : d.network === 'lan' ? 'Preview, on this network' : 'Preview in Discover'

/**
 * What this machine gives at this draft, on the effective layout. `blocked`: a copy that won't fit, or under 1 GB to give
 * on a split. Either way there's no amount to create at, so the disk has nothing to say.
 */
function offerFor(a: { draft: Draft; layout: Layout; cap: number; model: CatalogueModel; machine: MachineSnapshot; onDiskGB: number }) {
  const { draft, layout, model, machine } = a
  const limitGB = machine.usableModelMemoryGB
  const { max, ok } = memoryBounds({ limitGB, memoryGB: model.memoryGB })
  const fairGB = fairShareGB(model.memoryGB, a.cap, max)
  const split = layout === 'split'
  const blocked = split ? !ok : !fullCopyFits(limitGB, model.memoryGB)
  const giveGB = !split ? model.memoryGB : ok ? Math.min(draft.giveGB ?? fairGB, max) : 0
  const need = diskNeedGB({ network: draft.network, layout, sizeGB: model.sizeGB }, giveGB)
  return { fairGB, blocked, giveGB, diskShortGB: blocked ? 0 : Math.max(0, tenths(need - machine.freeDiskGB - a.onDiskGB)) }
}

export function Create() {
  const { user, displayName } = useSession()
  const { identity, snapshot } = useMachine()
  const { diskUsage, mine } = useLooms()
  const [draft, setDraft] = useState(newDraft)
  const [created, setCreated] = useState<Created | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [nameInvalid, setNameInvalid] = useState(false)
  const inFlight = useRef(false)
  const focusNext = useRef<string | null>(null)   // the element id to focus after the next render

  useEffect(() => {
    if (focusNext.current === null) return
    document.getElementById(focusNext.current)?.focus()
    focusNext.current = null
  })

  const model = modelById(draft.modelId) ?? catalogue[0]
  const patch = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }))
  const layout: Layout = draft.network === 'lan' ? 'split' : draft.layout
  const cap = clampInt(draft.cap, 2, 64)
  const offer = snapshot && offerFor({ draft, layout, cap, model, machine: snapshot, onDiskGB: modelOnDiskGB(diskUsage, model) })
  const given = offer?.giveGB ?? 0

  const another = () => {
    focusNext.current = 'create-name'
    setDraft(newDraft())
    setCreated(null)
    setMsg('')
    setNameInvalid(false)
  }

  /** One run at a time. What takes the button away or disables it stops a submit here too: a test or a stale Enter can still arrive. */
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (inFlight.current || !snapshot || !identity || !offer || offer.blocked || offer.diskShortGB > 0) return
    const name = draft.name.trim()
    if (!name || !(Array.from(name).length >= 3 && name.length <= 40)) {
      setNameInvalid(true)
      setMsg(name ? 'Use 3 to 40 characters.' : 'Name the loom.')
      document.getElementById('create-name')?.focus()
      return
    }

    inFlight.current = true
    setBusy(true)
    setMsg('')
    try {
      const { network, visibility } = draft
      const id = await createLoom(
        { name, description: draft.description.trim(), modelId: model.id, network, layout, visibility, cap },
        {
          uid: user.uid, displayName: clip(displayName, 80), machine: snapshot, nodeId: identity.nodeId, city: null,
          given: { memoryGB: offer.giveGB, computePct: draft.computePct },
        },
      )
      focusNext.current = 'created-title'
      setCreated({ id, name, network, layout, visibility, model, giveGB: offer.giveGB })
      announce('Loom created')
    } catch (err) {
      console.warn('Creating the loom failed', err)
      setMsg('Couldn’t create the loom. Try again.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  if (created) return <CreatedPanel created={created} onAnother={another} />

  const ready = snapshot !== null && identity !== null
  const card = {
    name: draft.name.trim(), description: draft.description.trim(), network: draft.network, layout, visibility: draft.visibility,
    cap, memberCount: 1, givenTotalTenths: Math.round(given * 10), ownerName: displayName,
  }

  return (
    <Page
      art={artFor(model.id)} modelId={model.id} title="Create" titleSecond="a loom"
      eyebrow={<>New loom<i className="pipe" />You own it and approve who joins</>}
    >
      <div className="create">
        <form className="create__form" id="create-form" noValidate onSubmit={(e) => void submit(e)}>
          <section className="card form">
            <h2 className="h">Loom</h2>
            <div className="fields">
              <div className="field">
                <label className="label" htmlFor="create-name">Name</label>
                <input
                  className="input" id="create-name" maxLength={40} value={draft.name} placeholder="Berlin Indie Hackers"
                  aria-describedby="create-msg" aria-invalid={nameInvalid || undefined}
                  onChange={(e) => {
                    setNameInvalid(false)
                    patch({ name: e.target.value })
                  }}
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="create-desc">One-line description</label>
                <input
                  className="input" id="create-desc" maxLength={80} value={draft.description} placeholder="What it’s for"
                  onChange={(e) => patch({ description: e.target.value })}
                />
              </div>
            </div>
          </section>
          <section className="card form">
            <div className="chead__t">
              <h2 className="h">Model</h2>
              <Hint about="models">Memory the model needs. Across the loom, or on each member with Copies.</Hint>
            </div>
            <fieldset className="mcards">
              <legend className="sr">Model</legend>
              {catalogue.map((m) => (
                <ModelCard key={m.id} model={m} on={m.id === draft.modelId} here={modelIsHere(diskUsage, m.id)} onPick={() => patch({ modelId: m.id, giveGB: null })} />
              ))}
            </fieldset>
          </section>
          <section className="card form">
            <h2 className="h">Who can join</h2>
            <div className="field">
              <span className="label">Network</span>
              <div className="row">
                <Segmented label="Network" value={draft.network} options={NET_OPTIONS} onChange={(network) => patch({ network })} />
                <span className="hint">{NET_HINT[draft.network]}</span>
                <Hint about={draft.network === 'lan' ? 'Local network mode' : 'Internet mode'}>{NET_TIP[draft.network]}</Hint>
              </div>
            </div>
            {draft.network === 'internet' && (
              <div className="field">
                <span className="label">Layout</span>
                <div className="row">
                  <Segmented label="Layout" value={draft.layout} options={LAYOUT_OPTIONS} onChange={(l) => patch({ layout: l })} />
                  <span className="hint">{LAYOUT_HINT[draft.layout]}</span>
                </div>
              </div>
            )}
            <div className="field">
              <span className="label">Visibility</span>
              <div className="row">
                <Segmented label="Visibility" value={draft.visibility} options={VIS_OPTIONS} onChange={(visibility) => patch({ visibility })} />
                <span className="hint">{VIS_HINT[draft.visibility]}</span>
              </div>
            </div>
            <CapField idPrefix="create" value={draft.cap} min={2} onChange={(n) => patch({ cap: n })} />
          </section>
          {snapshot && offer && (
            <GiveFields
              layout={layout} model={model} machine={snapshot} limitGB={snapshot.usableModelMemoryGB} otherLoomsGB={usedHereGB(mine, snapshot.machineId)}
              memoryGB={offer.giveGB} computePct={draft.computePct} suggestion={{ gb: offer.fairGB, text: `An equal share is ${gbText(offer.fairGB)} GB` }}
              thread={threadOf(model.id)} hintQ={GIVE_Q}
              onMemory={(giveGB) => patch({ giveGB })} onCompute={(computePct) => patch({ computePct })}
            >
              {offer.diskShortGB > 0 && <p className="hint hint--warn">Not enough disk: {gbText(offer.diskShortGB)} GB short.</p>}
            </GiveFields>
          )}
          <div style={{ padding: '6px 4px' }}>
            {/* In the tree when empty, to be announced; the warning class only with text, or its dot shows with nothing beside it. */}
            <p className={msg ? 'hint hint--warn create__msg' : 'create__msg'} id="create-msg" role="alert">{msg}</p>
            {!offer?.blocked && (
              <button className="go go--big" type="submit" disabled={!ready || busy || (offer?.diskShortGB ?? 0) > 0}>
                <Icon name="chevron" size={34} bold />{ready ? 'Create loom' : 'Checking this machine…'}
              </button>
            )}
          </div>
        </form>
        <aside className="create__side" aria-label="Preview">
          <p className="sec-head__t create__label">{previewLabel(draft)}</p>
          <LoomCard loom={card} model={model} state={PREVIEW_STATE} preview />
          <Capacity layout={layout} model={model} giveGB={given} cap={cap} />
        </aside>
      </div>
    </Page>
  )
}

function ModelCard({ model: m, on, here, onPick }: { model: CatalogueModel; on: boolean; here: boolean; onPick: () => void }) {
  const cut = m.name.lastIndexOf(' ')
  const thread = threadOf(m.id)
  return (
    <label className={['mcard', thread !== null && `t${thread}`, on && 'is-on'].filter(Boolean).join(' ')} htmlFor={`create-model-${m.id}`}>
      <input type="radio" name="create-model" id={`create-model-${m.id}`} value={m.id} checked={on} onChange={onPick} />
      {on && <span className="mcard__tick" aria-hidden="true"><Icon name="check" size={13} bold /></span>}
      {/* The space keeps the accessible name apart ("Qwen3 8B"); `.two` is a flex column, so it doesn't render. */}
      <span className="two"><span>{m.name.slice(0, cut)}</span>{' '}<span>{m.name.slice(cut + 1)}</span></span>
      <span style={{ display: 'grid', gap: 4 }}>
        <span className="dn dn--m"><small>~</small>{gbText(m.memoryGB)}<small> GB</small></span>
        <span className="mcard__meta">{here ? `${gbText(m.sizeGB)} GB · On this machine` : `${gbText(m.sizeGB)} GB download`}</span>
      </span>
    </label>
  )
}

/** What this loom has so far: the amount, and what's left for members to bring. A copy's owner always holds it all. */
function createdNote({ layout, model, giveGB }: Created): string {
  if (layout === 'copies') return `Every member holds a full copy, ${gbText(model.memoryGB)} GB.`
  const left = tenths(model.memoryGB - giveGB)
  const first = `You give ${gbText(giveGB)} of the ${gbText(model.memoryGB)} GB it needs.`
  return left > 0 ? `${first} It starts when members bring ${gbText(left)} GB more.` : first
}

function CreatedPanel({ created: c, onAnother }: { created: Created; onAnother: () => void }) {
  const about = c.visibility === 'private' ? 'Private: this ID is the only way in.'
    : c.network === 'lan' ? 'Shown to machines on this network.' : 'Also listed in Discover.'
  const thread = threadOf(c.model.id)
  return (
    <section className={thread === null ? 'done' : `done t${thread}`} aria-labelledby="created-title">
      <img className="hero__art" src={artUrl(artFor(c.model.id))} alt="" />
      <div className="hero__scrim" />
      <div className="done__c">
        <h1 className="display" id="created-title" tabIndex={-1}>{c.name}{' '}<br /><span className="dim">is ready</span></h1>
        <div className="idbox gl">
          <div style={{ display: 'grid', gap: 6 }}>
            <span className="row"><span className="hint">Loom ID</span><Hint about="the loom ID">{about}</Hint></span>
            <DotNumeral value={c.id} size="l" />
          </div>
          <CopyButton text={c.id} what="loom ID" />
        </div>
        <p className="hint" style={{ fontSize: 15 }}>{createdNote(c)}</p>
        <div className="row">
          <a className="btn btn--white" href={href.loom(c.id)}>Open loom</a>
          <button type="button" className="btn btn--glass" onClick={onAnother}>Create another</button>
        </div>
      </div>
    </section>
  )
}
