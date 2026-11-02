// Create a loom: the form, a live preview card with its capacity, and the new loom's ID once created.
import { Timestamp } from 'firebase/firestore'
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import { catalogue, modelById, type CatalogueModel } from '../../catalogue/catalogue'
import { modelIsHere, modelOnDiskGB } from '../../checks/disk'
import { evaluateChecks, type CardState } from '../../checks/evaluate'
import { meetsMemoryFloor, memoryFloor } from '../../checks/memory'
import { Icon } from '../../components/Icon'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { isSplit } from '../../data/layout'
import { createLoom, type NewLoom } from '../../data/looms'
import type { Layout, LoomDoc, Minimums, NetworkMode } from '../../data/types'
import type { SpeedResult } from '../../ipc/commands'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { CopyButton } from '../common/CopyButton'
import { clip, gbText } from '../common/format'
import { Hint } from '../common/Hint'
import { LoomCard } from '../common/LoomCard'
import { useLooms } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { CapField, clampInt, clampMinimums, MinimumsFields } from '../common/MinimumsFields'
import { threadVar } from '../common/threads'
import { href } from '../routes'
import { Capacity } from './Capacity'

type Speeds = Pick<Minimums, 'downMbps' | 'upMbps' | 'latencyMs'>
type Visibility = LoomDoc['visibility']
interface Created { id: string; name: string; network: NetworkMode; layout: Layout; visibility: Visibility; model: CatalogueModel }

const DEFAULT_SPEEDS: Speeds = { downMbps: 50, upMbps: 10, latencyMs: 150 }
const NO_SPEEDS: Speeds = { downMbps: null, upMbps: null, latencyMs: null }
const newDraft = (): NewLoom => ({
  name: '', description: '', modelId: catalogue[0].id, network: 'internet', layout: 'copies', visibility: 'public', cap: 8,
  minimums: { cpuCores: 4, gpu: 'none', vramGB: null, ramGB: 16, os: ['macos', 'windows', 'linux'], ...DEFAULT_SPEEDS },
})

const NET_OPTIONS: SegmentedOption<NetworkMode>[] = [{ value: 'lan', label: 'Local network' }, { value: 'internet', label: 'Internet' }]
const LAYOUT_OPTIONS: SegmentedOption<Layout>[] = [{ value: 'copies', label: 'Copies' }, { value: 'split', label: 'Split' }]
const VIS_OPTIONS: SegmentedOption<Visibility>[] = [{ value: 'public', label: 'Public' }, { value: 'private', label: 'Private' }]
const NET_HINT: Record<NetworkMode, string> = { lan: 'Same network only.', internet: 'Join from anywhere.' }
const LAYOUT_HINT: Record<Layout, string> = {
  copies: 'A full copy on every machine.',
  split: 'Split across machines when one can’t hold it. Slower then: every token crosses the internet.',
}
const NET_TIP: Record<NetworkMode, string> = {
  lan: 'Only machines on the same local network can join. The model is split across machines, so it can be bigger than any one of them. Never leaves the network.',
  internet: 'Machines join from anywhere. Layout sets how they hold the model.',
}
const VIS_HINT: Record<Visibility, string> = { public: 'Listed in Discover.', private: 'Joined by ID only.' }
const PREVIEW_STATE: CardState = { kind: 'qualify', text: 'You qualify', shortGroups: [] }
const SPEED_ERROR = 'Couldn’t reach the Shareloom server.'
const FIELD_ID = { vramGB: 'create-vram', ramGB: 'create-ram' } as const

const previewLabel = (d: NewLoom) =>
  d.visibility === 'private' ? 'Preview, as seen with the ID' : d.network === 'lan' ? 'Preview, on this network' : 'Preview in Discover'

export function Create() {
  const { user, displayName } = useSession()
  const { identity, snapshot, runSpeedTest } = useMachine()
  const { diskUsage } = useLooms()
  const [draft, setDraft] = useState(newDraft)
  const [created, setCreated] = useState<Created | null>(null)
  const [busy, setBusy] = useState<'testing' | 'creating' | null>(null)
  const [msg, setMsg] = useState('')
  const [nameInvalid, setNameInvalid] = useState(false)
  const inFlight = useRef(false)
  const lastSpeeds = useRef(DEFAULT_SPEEDS)       // restored when the network goes back to internet
  const focusNext = useRef<string | null>(null)   // the element id to focus after the next render

  useEffect(() => {
    if (focusNext.current === null) return
    document.getElementById(focusNext.current)?.focus()
    focusNext.current = null
  })

  const model = modelById(draft.modelId) ?? catalogue[0]
  const patch = (p: Partial<NewLoom>) => setDraft((d) => ({ ...d, ...p }))

  const setNetwork = (network: NetworkMode) => {
    if (network === draft.network) return
    const m = draft.minimums
    if (network === 'lan') lastSpeeds.current = { downMbps: m.downMbps, upMbps: m.upMbps, latencyMs: m.latencyMs }
    patch({ network, minimums: { ...m, ...(network === 'lan' ? NO_SPEEDS : lastSpeeds.current) } })
  }

  const fixMinimum = (gb: number) => {
    const { field } = memoryFloor(draft.minimums.gpu, model.memoryGB)
    patch({ minimums: { ...draft.minimums, [field]: gb } })
    document.getElementById(FIELD_ID[field])?.focus()
    announce(`Minimum set to ${gb} GB`)
  }

  const another = () => {
    lastSpeeds.current = DEFAULT_SPEEDS
    focusNext.current = 'create-name'
    setDraft(newDraft())
    setCreated(null)
    setMsg('')
    setNameInvalid(false)
  }

  /** Validates in the mockup's order, checks this machine against the loom, then creates it. One run at a time. */
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (inFlight.current || !snapshot || !identity) return
    // The values the rules check: whole numbers in range, no speed minimums on lan. The form shows them too.
    const name = draft.name.trim()
    const cap = clampInt(draft.cap, 2, 64)
    const minimums = clampMinimums(draft.minimums, draft.network)
    const { network, layout, visibility } = draft
    const internet = network === 'internet'
    const copies = internet && layout === 'copies'
    setDraft({ ...draft, cap, minimums })
    const stop = (text: string, focusId: string | null) => {
      setMsg(text)
      if (focusId) document.getElementById(focusId)?.focus()
    }
    if (!name || !(Array.from(name).length >= 3 && name.length <= 40)) {
      setNameInvalid(true)
      return stop(name ? 'Use 3 to 40 characters.' : 'Name the loom.', 'create-name')
    }
    if (minimums.os.length === 0) return stop('Pick at least one operating system.', 'create-os-macos')
    if (copies && !meetsMemoryFloor(minimums, model.memoryGB)) {
      const floor = memoryFloor(minimums.gpu, model.memoryGB)
      return stop(`Set the minimum memory to ${floor.gb} GB or more.`, FIELD_ID[floor.field])
    }

    inFlight.current = true
    setMsg('')
    try {
      // The render's snapshot keeps `speed: null` after the test, so the checks and the seed use this run's result.
      let result: SpeedResult | null = null
      if (internet && !snapshot.speed) {
        setBusy('testing')
        result = await runSpeedTest().catch(() => null)
        if (!result) return stop(SPEED_ERROR, null)
      }
      const machine = result ? { ...snapshot, speed: { ...result, at: Timestamp.now() } } : snapshot
      const check = evaluateChecks({
        network, layout: network === 'lan' ? 'split' : layout, minimums, model, machine, modelOnDiskGB: modelOnDiskGB(diskUsage, model), sameNetwork: true,
      })
      if (!check.allPass) {
        const shorts = check.failed.map((r) => r.short).join(', ')
        return stop(shorts ? `This machine is below these minimums: ${shorts}.` : SPEED_ERROR, null)
      }
      setBusy('creating')
      const id = await createLoom(
        { name, description: draft.description.trim(), modelId: model.id, network, layout, visibility, cap, minimums },
        { uid: user.uid, displayName: clip(displayName, 80), machine, nodeId: identity.nodeId, city: null },
      )
      focusNext.current = 'created-title'
      setCreated({ id, name, network, layout: network === 'lan' ? 'split' : layout, visibility, model })
      announce('Loom created')
    } catch (err) {
      console.warn('Creating the loom failed', err)
      setMsg('Couldn’t create the loom. Try again.')
    } finally {
      inFlight.current = false
      setBusy(null)
    }
  }

  const ready = snapshot !== null && identity !== null
  const submitLabel = !ready ? 'Checking this machine…' : busy === 'testing' ? 'Testing this machine…' : 'Create loom'
  const card = {
    name: draft.name.trim(), description: draft.description.trim(), network: draft.network,
    layout: draft.network === 'lan' ? 'split' as const : draft.layout, visibility: draft.visibility,
    cap: clampInt(draft.cap, 2, 64), memberCount: 1, minimums: clampMinimums(draft.minimums, draft.network), ownerName: displayName,
  }

  return (
    <>
      <header className="view-head"><div className="title"><h1 tabIndex={-1}>Create a loom</h1></div></header>
      <div className="create">
        <div className="create__form">
          {created ? <CreatedPanel created={created} onAnother={another} /> : (
            <form id="create-form" noValidate onSubmit={(e) => void submit(e)}>
              <section>
                <h2 className="h2">Loom</h2>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="create-name">Name</label>
                    <input
                      className="input input--sm" id="create-name" maxLength={40} value={draft.name} placeholder="Berlin Indie Hackers"
                      aria-describedby="create-msg" aria-invalid={nameInvalid || undefined}
                      onChange={(e) => {
                        setNameInvalid(false)
                        patch({ name: e.target.value })
                      }}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="create-desc">One-line description</label>
                    <input
                      className="input input--sm" id="create-desc" maxLength={80} value={draft.description} placeholder="What it’s for"
                      onChange={(e) => patch({ description: e.target.value })}
                    />
                  </div>
                </div>
              </section>
              <section>
                <div className="label-row">
                  <h2 className="h2">Model</h2>
                  <Hint about="models">Memory the model needs. Copies: on each member. Split and Local: across the loom.</Hint>
                </div>
                <fieldset className="model-list">
                  <legend className="sr">Model</legend>
                  {catalogue.map((m) => (
                    <label key={m.id} className="model-opt" htmlFor={`create-model-${m.id}`} style={{ '--c': threadVar(m.id) } as CSSProperties}>
                      <input
                        type="radio" name="create-model" id={`create-model-${m.id}`} value={m.id} checked={m.id === draft.modelId}
                        onChange={() => patch({ modelId: m.id })}
                      />
                      <i className="dot" />
                      <span className="model-opt__name">{m.name}</span>
                      <span className="model-opt__meta">{`${m.family} · ${gbText(m.sizeGB)} GB${modelIsHere(diskUsage, m.id) ? ' · On this machine' : ''}`}</span>
                      <span className="model-opt__need">{`~${gbText(m.memoryGB)} GB`}</span>
                    </label>
                  ))}
                </fieldset>
              </section>
              <section>
                <h2 className="h2">Who can join</h2>
                <div className="form-grid">
                  <div className="field">
                    <span className="label">Network</span>
                    <div className="inline-row">
                      <Segmented label="Network" value={draft.network} options={NET_OPTIONS} className="seg--inset" onChange={setNetwork} />
                      <span className="hint">{NET_HINT[draft.network]}</span>
                      <Hint about={draft.network === 'lan' ? 'Local network mode' : 'Internet mode'}>{NET_TIP[draft.network]}</Hint>
                    </div>
                  </div>
                  {draft.network === 'internet' && (
                    <div className="field">
                      <span className="label">Layout</span>
                      <div className="inline-row">
                        <Segmented
                          label="Layout" value={draft.layout} options={LAYOUT_OPTIONS} className="seg--inset"
                          onChange={(layout) => patch({ layout })}
                        />
                        <span className="hint">{LAYOUT_HINT[draft.layout]}</span>
                      </div>
                    </div>
                  )}
                  <div className="field">
                    <span className="label">Visibility</span>
                    <div className="inline-row">
                      <Segmented
                        label="Visibility" value={draft.visibility} options={VIS_OPTIONS} className="seg--inset"
                        onChange={(visibility) => patch({ visibility })}
                      />
                      <span className="hint">{VIS_HINT[draft.visibility]}</span>
                    </div>
                  </div>
                  <CapField idPrefix="create" value={draft.cap} min={2} onChange={(cap) => patch({ cap })} />
                </div>
              </section>
              <section>
                <div className="label-row">
                  <h2 className="h2">Minimums</h2>
                  <Hint about="minimums">Each machine is tested against these before it joins.</Hint>
                </div>
                <div className="form-grid">
                  <MinimumsFields idPrefix="create" network={draft.network} value={draft.minimums} onChange={(minimums) => patch({ minimums })} />
                </div>
              </section>
              <p className="field-msg section" id="create-msg" role="alert">{msg}</p>
              <div className="create__submit">
                <button className="btn btn--primary" type="submit" disabled={!ready || busy !== null}>
                  <span>{submitLabel}</span><span className="arrow"><Icon name="arrow" /></span>
                </button>
              </div>
            </form>
          )}
        </div>
        <aside className="create__preview" aria-label="Preview">
          <p className="preview-label">{previewLabel(draft)}</p>
          <LoomCard loom={card} model={model} state={PREVIEW_STATE} preview />
          <Capacity draft={draft} model={model} onFix={fixMinimum} />
        </aside>
      </div>
    </>
  )
}

function CreatedPanel({ created: c, onAnother }: { created: Created; onAnother: () => void }) {
  const about = c.visibility === 'private' ? 'Private: this ID is the only way in.'
    : c.network === 'lan' ? 'Shown to machines on this network.' : 'Also listed in Discover.'
  const need = gbText(c.model.memoryGB)
  return (
    <section className="created" aria-labelledby="created-title">
      <span className="created__mark glass glass--chip"><Icon name="check" size={22} /></span>
      <h2 id="created-title" tabIndex={-1}>{`${c.name} is ready`}</h2>
      <div className="kv">
        <span>Loom ID <Hint about="the loom ID">{about}</Hint></span>
        <div className="id-box"><span className="mono id-box__id">{c.id}</span><CopyButton text={c.id} what="loom ID" /></div>
      </div>
      <p className="hint">
        {!isSplit(c) ? `Each member needs about ${need} GB.` : `${c.model.name} starts at about ${need} GB across members.`}
      </p>
      <div className="form-actions">
        <a className="btn btn--dark btn--sm" href={href.loom(c.id)}>Open loom</a>
        <button type="button" className="btn btn--glass btn--sm" onClick={onAnother}>Create another</button>
      </div>
    </section>
  )
}
