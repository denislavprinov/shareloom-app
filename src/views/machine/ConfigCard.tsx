// One loom's model configuration on this machine. What it gives was set before joining and only reads here; when to run
// and pause can change. A change shows at once and is saved 400 ms after the last one; the background `runtime_sync`
// follows from the config subscription.
import { useEffect, useRef, useState } from 'react'
import { computeName, feelsSlowAboveGB } from '../../checks/give'
import { gte } from '../../checks/memory'
import { threadOf } from '../../components/art'
import { MChip } from '../../components/MChip'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { saveConfig } from '../../data/configs'
import { isSplit } from '../../data/layout'
import type { ModelConfig } from '../../data/types'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { gbText } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms, type MyLoom } from '../common/LoomsContext'
import { layerShareGB } from '../common/loomState'
import { netLabel } from '../common/parts'
import { myStatus } from '../common/status'
import { StatusPill } from '../common/StatusPill'

type RunWhen = ModelConfig['runWhen']
type Choices = Pick<ModelConfig, 'runWhen' | 'paused'>

const WHEN: SegmentedOption<RunWhen>[] = [
  { value: 'always', label: 'Always' },
  { value: 'plugged-in', label: 'Only when plugged in' },
  { value: 'idle', label: 'Only when idle' },
]
const WHEN_HINT: Record<RunWhen, string> = {
  always: 'Whenever this machine is on.',
  'plugged-in': 'Pauses on battery.',
  idle: 'After 5 minutes without input.',
}
const SAVE_DEBOUNCE_MS = 400
const SAVE_FAILED = 'Couldn’t save. Try again.'
const NO_CHOICES: Choices = { runWhen: 'always', paused: false }
const SET_WHEN = {
  owner: 'Set when you created this loom. It can’t change.',
  member: 'Set when you joined. To change it, leave the loom and ask to join again.',
}

export function ConfigCard({ entry }: { entry: MyLoom }) {
  const { loom, role, model, config, member, runtime } = entry
  const { user, identity } = useSession()
  const { progress } = useLooms()
  const [draft, setDraft] = useState<Choices | null>(null)
  const [failed, setFailed] = useState(false)
  // The save waiting for its debounce: run at once if the card unmounts first.
  const pending = useRef<{ timer?: ReturnType<typeof setTimeout>; run?: () => void }>({})

  // The member doc's amounts, or the config's for a member from before amounts. Every save carries them: `saveConfig` rejects no memory.
  const memoryGB = member?.givenMemoryGB ?? config?.memoryGB ?? null
  const gpuCapPct = member?.computePct ?? config?.gpuCapPct ?? null
  const { runWhen, paused } = draft ?? config ?? NO_CHOICES
  const editable = model !== undefined && memoryGB !== null && gpuCapPct !== null

  useEffect(() => {
    const p = pending.current
    return () => {
      clearTimeout(p.timer)
      p.run?.()
    }
  }, [])

  function change(patch: Partial<Choices>) {
    if (memoryGB === null || gpuCapPct === null) return
    const next = { runWhen, paused, ...patch }
    setDraft(next)
    setFailed(false)
    const uid = user.uid
    const machineId = identity?.machineId ?? null
    const p = pending.current
    clearTimeout(p.timer)
    p.run = () => {
      p.timer = undefined
      p.run = undefined
      const fail = (e: unknown) => {
        console.warn('Saving the config failed', e)
        setFailed(true)
        announce(SAVE_FAILED)
      }
      if (machineId === null) fail(new Error('No machine identity yet'))
      else saveConfig(uid, machineId, loom.id, { memoryGB, gpuCapPct, ...next }).catch(fail)
    }
    p.timer = setTimeout(p.run, SAVE_DEBOUNCE_MS)
  }

  const status = myStatus({
    loom, runtime, paused, progress: progress[loom.modelId] ?? null,
    sizeGB: model?.sizeGB ?? 0, layerCount: model?.layers ?? 0, memberCount: loom.memberCount, cap: loom.cap, sharePct: null,
  })
  const split = isSplit(loom)
  const layers = split && model ? runtime?.layers ?? null : null
  const share = !split ? 'Full copy' : layers && model ? `layers ${layers[0]}–${layers[1]} of ${model.layers}` : null
  const thread = threadOf(loom.modelId)
  const compute = member ? computeName(member.machine) : 'GPU'
  const slowGB = member && compute === 'CPU' ? feelsSlowAboveGB(member.machine.ramGB) : null
  const setWhen = SET_WHEN[role]

  return (
    <article className={thread === null ? 'cfg gl gl--deep' : `cfg gl gl--deep t${thread}`}>
      <header className="cfg__head">
        <div className="cfg__who">
          <h3>{loom.name}</h3>
          <div className="row">
            <MChip model={model ?? { id: loom.modelId, name: loom.modelId }} dark />
            <span className="tag tag--dark">{netLabel(loom, false)}</span>
            {compute === 'CPU' && <span className="tag tag--dark">On the CPU</span>}
            {share && <span className="hint num">{share}</span>}
          </div>
        </div>
        <StatusPill status={status} withSub={status.kind === 'waiting'} />
      </header>
      <div className="cfg__grid">
        <div className="field">
          <div className="rulerf__top">
            <span className="label">Memory given<Hint about="the memory you gave">{setWhen}</Hint></span>
            <span className="rulerf__v">{memoryGB === null ? '–' : `${gbText(memoryGB)} GB`}</span>
          </div>
          {layers && model && <p className="hint">Holds {gbText(layerShareGB(layers, model))} GB of the model now.</p>}
          {!split && model && <p className="hint">A full copy always takes {gbText(model.memoryGB)} GB.</p>}
          {slowGB !== null && memoryGB !== null && !gte(slowGB, memoryGB) && (
            <p className="hint hint--warn">Above {gbText(slowGB)} GB this machine may feel slow.</p>
          )}
        </div>
        <div className="field">
          <div className="rulerf__top">
            <span className="label">{`${compute} given`}<Hint about={`the ${compute} you gave`}>{setWhen}</Hint></span>
            <span className="rulerf__v">{gpuCapPct === null ? '–' : `${gpuCapPct}%`}</span>
          </div>
        </div>
        <div className="field cfg__when">
          <span className="label">When to run</span>
          <Segmented
            label="When to run" className="seg--dark seg--s" value={runWhen} options={WHEN} disabled={!editable}
            onChange={(v) => change({ runWhen: v })}
          />
          <p className="hint">{WHEN_HINT[runWhen]}</p>
        </div>
        <div className="field">
          <span className="label">Pause<Hint about="pausing">Paused looms free their memory.</Hint></span>
          <label className="sw">
            <input
              type="checkbox" role="switch" checked={paused} disabled={!editable}
              onChange={(e) => change({ paused: e.target.checked })}
            />
            <span className="sw__t" aria-hidden="true" />
            Pause in this loom
          </label>
        </div>
      </div>
      {failed && <p className="hint hint--warn">{SAVE_FAILED}</p>}
    </article>
  )
}
