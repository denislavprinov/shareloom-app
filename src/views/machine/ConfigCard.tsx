// One loom's model configuration on this machine: memory to give, GPU cap, when to run, pause. A change shows at once
// and is saved 400 ms after the last one; the background `runtime_sync` follows from the config subscription.
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { gte, tenths } from '../../checks/memory'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import { saveConfig } from '../../data/configs'
import { isSplit } from '../../data/layout'
import type { ModelConfig } from '../../data/types'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { gbText } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms, type MyLoom } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { ModelChip, NetChip, StatusBlock } from '../common/parts'
import { defaultConfig, memoryBounds } from '../common/runtimeLooms'
import { myStatus } from '../common/status'
import { threadVar } from '../common/threads'

type Config = Omit<ModelConfig, 'updatedAt'>
type RunWhen = ModelConfig['runWhen']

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
const NO_CONFIG: Config = { memoryGB: 0, gpuCapPct: 80, runWhen: 'always', paused: false }

/** Where the thumb sits, for the track's `--fill`. */
const fill = (value: number, min: number, max: number) =>
  ({ '--fill': `${max > min ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100)) : 100}%` }) as CSSProperties

export function ConfigCard({ entry }: { entry: MyLoom }) {
  const { loom, model, runtime } = entry
  const { user, identity } = useSession()
  const usableGB = useMachine().probe?.usableModelMemoryGB ?? null
  const { progress } = useLooms()
  const id = useId()
  const [draft, setDraft] = useState<Config | null>(null)
  const [failed, setFailed] = useState(false)
  // The save waiting for its debounce: run at once if the card unmounts first.
  const pending = useRef<{ timer?: ReturnType<typeof setTimeout>; run?: () => void }>({})
  const memorySlider = useRef<HTMLInputElement>(null)

  const bounds = model && usableGB !== null ? memoryBounds(loom, loom.minimums, model, usableGB) : null
  // Until the background writes its default config, show that default.
  const base = entry.config ?? (model && usableGB !== null ? defaultConfig(loom, loom.minimums, model, usableGB) : NO_CONFIG)
  const { memoryGB, gpuCapPct, runWhen, paused } = draft ?? base
  const value: Config = { memoryGB, gpuCapPct, runWhen, paused }

  useEffect(() => {
    const p = pending.current
    return () => {
      clearTimeout(p.timer)
      p.run?.()
    }
  }, [])

  function change(patch: Partial<Config>) {
    const next = { ...value, ...patch }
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
      else saveConfig(uid, machineId, loom.id, next).catch(fail)
    }
    p.timer = setTimeout(p.run, SAVE_DEBOUNCE_MS)
  }

  const status = myStatus({
    loom, runtime, paused: value.paused, progress: progress[loom.modelId] ?? null,
    sizeGB: model?.sizeGB ?? 0, layerCount: model?.layers ?? 0, memberCount: loom.memberCount, cap: loom.cap, sharePct: null,
  })
  const split = isSplit(loom)
  const share = !split ? <span>Full copy</span>
    : runtime?.layers && model ? <span className="num">layers {runtime.layers[0]}–{runtime.layers[1]} of {model.layers}</span>
    : null
  const memHint = !bounds || !model ? null
    : !bounds.ok ? <p className="hint is-warn">This machine can’t give the {gbText(bounds.min)} GB this loom needs.</p>
    : <p className="hint">{!split ? `Full copy needs ${gbText(model.memoryGB)} GB` : 'Layers follow the memory you give.'}</p>
  const splitInternet = split && loom.network === 'internet'
  // The loom's minimums can sit above the model, and the offer stays on the slider.
  const wholeGB = bounds && model ? Math.max(bounds.min, tenths(model.memoryGB)) : 0
  const wholeHint = !splitInternet || !bounds?.ok || !model ? null
    : gte(value.memoryGB, model.memoryGB) ? <p className="hint">Holds the whole model.</p>
    : gte(bounds.max, model.memoryGB) ? (
      <div className="inline-row">
        <p className="hint">{`${gbText(wholeGB)} GB holds the whole model.`}</p>
        <button
          type="button" className="btn btn--glass btn--xs"
          onClick={() => {
            change({ memoryGB: wholeGB })
            memorySlider.current?.focus()   // the button goes with this click
          }}
        >{`Give ${gbText(wholeGB)} GB`}</button>
      </div>
    )
    : null

  return (
    <article className="config" style={{ '--c': threadVar(loom.modelId) } as CSSProperties}>
      <span className="thread" aria-hidden="true" />
      <div>
        <header className="config__head">
          <div>
            <h3>{loom.name}</h3>
            <div className="card__meta">
              <ModelChip model={model ?? { id: loom.modelId, name: loom.modelId }} />
              <NetChip loom={loom} />
              {share}
            </div>
          </div>
          <StatusBlock status={status} withSub={false} />
        </header>
        <div className="config__grid">
          <div className="field">
            <div className="field__top">
              <span className="label-row">
                <label className="label" htmlFor={`${id}-mem`}>Memory to give</label>
                {splitInternet && (
                  <Hint about="memory to give">What this loom may use here while this machine serves. Standing by uses none of it.</Hint>
                )}
              </span>
              <output htmlFor={`${id}-mem`}>{gbText(value.memoryGB)} GB</output>
            </div>
            <input
              ref={memorySlider} type="range" id={`${id}-mem`} min={bounds?.min ?? 0} max={bounds?.max ?? 0} step={0.1} value={value.memoryGB}
              disabled={!bounds?.ok} style={fill(value.memoryGB, bounds?.min ?? 0, bounds?.max ?? 0)}
              onChange={(e) => change({ memoryGB: tenths(Number(e.target.value)) })}
            />
            {memHint}
            {wholeHint}
          </div>
          <div className="field">
            <div className="field__top">
              <span className="label-row">
                <label className="label" htmlFor={`${id}-gpu`}>GPU use cap</label>
                <Hint about="the GPU cap">Shareloom never uses more of the GPU than this.</Hint>
              </span>
              <output htmlFor={`${id}-gpu`}>{value.gpuCapPct}%</output>
            </div>
            <input
              type="range" id={`${id}-gpu`} min={10} max={100} step={5} value={value.gpuCapPct} disabled={!model}
              style={fill(value.gpuCapPct, 10, 100)} onChange={(e) => change({ gpuCapPct: Number(e.target.value) })}
            />
          </div>
          <div className="field">
            <span className="label">When to run</span>
            <Segmented
              label="When to run" className="seg--inset seg--sm" value={value.runWhen} options={WHEN} disabled={!model}
              onChange={(v) => change({ runWhen: v })}
            />
            <p className="hint">{WHEN_HINT[value.runWhen]}</p>
          </div>
          <div className="field">
            <div className="label-row">
              <span className="label">Pause</span>
              <Hint about="pausing">Paused looms free their memory.</Hint>
            </div>
            <label className="switch">
              <input
                type="checkbox" role="switch" checked={value.paused} disabled={!model}
                onChange={(e) => change({ paused: e.target.checked })}
              />
              <span className="switch__track" aria-hidden="true" />
              Pause in this loom
            </label>
          </div>
        </div>
        {failed && <p className="hint is-warn">{SAVE_FAILED}</p>}
      </div>
    </article>
  )
}
