// The mockup's reqFields() and capField() as controlled components, shared by Create and Settings.
import { useState, type CSSProperties, type ReactNode } from 'react'
import { Segmented, type SegmentedOption } from '../../components/Segmented'
import type { Minimums, NetworkMode, OsFamily } from '../../data/types'
import { osName } from './format'
import { Hint } from './Hint'

// oxlint-disable-next-line react/only-export-components
export const clampInt = (v: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, Math.round(Number.isFinite(v) ? v : lo)))

/** The value the rules accept: whole numbers in range, vramGB only for 'vram', no speed minimums on lan. */
// oxlint-disable-next-line react/only-export-components
export function clampMinimums(m: Minimums, network: NetworkMode): Minimums {
  const speed = (v: number | null, hi: number) => (v == null ? null : clampInt(v, 1, hi))
  return {
    ...m,
    cpuCores: clampInt(m.cpuCores, 1, 128),
    ramGB: clampInt(m.ramGB, 2, 1024),
    vramGB: m.gpu === 'vram' ? clampInt(m.vramGB ?? 8, 1, 192) : null,
    downMbps: network === 'lan' ? null : speed(m.downMbps, 10000),
    upMbps: network === 'lan' ? null : speed(m.upMbps, 10000),
    latencyMs: network === 'lan' ? null : speed(m.latencyMs, 1000),
  }
}

const OS_ORDER: OsFamily[] = ['macos', 'windows', 'linux']
const GPU_OPTIONS: SegmentedOption<Minimums['gpu']>[] = [
  { value: 'none', label: 'None required' }, { value: 'any', label: 'Any GPU' }, { value: 'vram', label: 'Min. VRAM' },
]
const DEFAULT_VRAM = 8

/**
 * A number input that keeps what is typed and reports each number as it is typed; on blur it rounds
 * and clamps to `lo..hi` (an empty field goes back to the last value). A new `value` from outside
 * replaces the text.
 */
function NumInput({ id, value, lo, hi, disabled, onChange }: {
  id: string; value: number | null; lo: number; hi: number; disabled?: boolean; onChange: (n: number) => void
}) {
  const [text, setText] = useState(value === null ? '' : String(value))
  const [shown, setShown] = useState(value)
  if (value !== shown) {
    setShown(value)
    setText(value === null ? '' : String(value))
  }
  return (
    <input
      className="input input--sm num" type="number" id={id} min={lo} max={hi} step="1" inputMode="numeric"
      value={text} disabled={disabled}
      onChange={(e) => {
        const t = e.target.value
        setText(t)
        const n = Number(t)
        if (t.trim() === '' || !Number.isFinite(n)) return
        setShown(n)
        onChange(n)
      }}
      onBlur={() => {
        const raw = text.trim() === '' ? value : Number(text)
        if (raw === null) return
        const n = clampInt(raw, lo, hi)
        setText(String(n))
        setShown(n)
        if (n !== value) onChange(n)
      }}
    />
  )
}

function NumField({ id, label, unit, value, lo, hi, hint, onChange }: {
  id: string; label: string; unit: string; value: number | null; lo: number; hi: number
  hint?: ReactNode; onChange: (n: number) => void
}) {
  return (
    <div className="field">
      <div className="label-row"><label className="label" htmlFor={id}>{label}</label>{hint}</div>
      <div className="input-unit">
        <NumInput id={id} value={value} lo={lo} hi={hi} onChange={onChange} /><span className="unit">{unit}</span>
      </div>
    </div>
  )
}

const TICK = (
  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 6.2 5 8.6 9.6 3.6" />
  </svg>
)

/**
 * A loom's minimums. The VRAM input is enabled only for `Min. VRAM`; leaving it sends `vramGB: null`
 * and coming back restores the last VRAM value (else 8). Internet looms add Download, Upload and Latency.
 */
export function MinimumsFields({ idPrefix: p, network, value, onChange }: {
  idPrefix: string; network: NetworkMode; value: Minimums; onChange: (m: Minimums) => void
}) {
  const [lastVram, setLastVram] = useState(value.vramGB ?? DEFAULT_VRAM)
  if (value.vramGB !== null && value.vramGB !== lastVram) setLastVram(value.vramGB)

  const set = (patch: Partial<Minimums>) => onChange({ ...value, ...patch })
  const toggleOs = (f: OsFamily, on: boolean) => set({ os: OS_ORDER.filter((o) => (o === f ? on : value.os.includes(o))) })

  return (
    <>
      <div className="fields">
        <NumField id={`${p}-cpu`} label="CPU" unit="cores" value={value.cpuCores} lo={1} hi={128} onChange={(n) => set({ cpuCores: n })} />
        <NumField id={`${p}-ram`} label="RAM" unit="GB" value={value.ramGB} lo={2} hi={1024} onChange={(n) => set({ ramGB: n })} />
      </div>
      <div className="field">
        <div className="label-row">
          <span className="label">GPU</span>
          <Hint about="GPU minimums">On Apple silicon, VRAM is the unified memory the GPU can use.</Hint>
        </div>
        <div className="gpu-row">
          <Segmented
            label="GPU" value={value.gpu} options={GPU_OPTIONS} className="seg--inset seg--sm"
            onChange={(gpu) => set({ gpu, vramGB: gpu === 'vram' ? lastVram : null })}
          />
          <div className="input-unit">
            <label className="sr" htmlFor={`${p}-vram`}>Minimum VRAM in GB</label>
            <NumInput
              id={`${p}-vram`} value={value.vramGB ?? lastVram} lo={1} hi={192} disabled={value.gpu !== 'vram'}
              onChange={(n) => set({ vramGB: n })}
            />
            <span className="unit">GB</span>
          </div>
        </div>
      </div>
      <fieldset className="field">
        <legend className="label">Operating systems</legend>
        <div className="os-row">
          {OS_ORDER.map((f) => (
            <label key={f} className="check" htmlFor={`${p}-os-${f}`}>
              <input type="checkbox" id={`${p}-os-${f}`} checked={value.os.includes(f)} onChange={(e) => toggleOs(f, e.target.checked)} />
              <span className="box">{TICK}</span>{osName(f)}
            </label>
          ))}
        </div>
      </fieldset>
      {network === 'internet' && (
        <div className="fields">
          <NumField id={`${p}-down`} label="Download" unit="Mbps" value={value.downMbps} lo={1} hi={10000} onChange={(n) => set({ downMbps: n })} />
          <NumField id={`${p}-up`} label="Upload" unit="Mbps" value={value.upMbps} lo={1} hi={10000} onChange={(n) => set({ upMbps: n })} />
          <NumField
            id={`${p}-latency`} label="Latency" unit="ms" value={value.latencyMs} lo={1} hi={1000} onChange={(n) => set({ latencyMs: n })}
            hint={<Hint about="latency">The longest round trip to the relay a machine may have.</Hint>}
          />
        </div>
      )}
    </>
  )
}

/** The participant cap: a slider and a number, `min..64` (min is at least 2), whole numbers. */
export function CapField({ idPrefix: p, value, min, onChange }: {
  idPrefix: string; value: number; min: number; onChange: (n: number) => void
}) {
  const lo = Math.max(2, min)
  const fill = ((clampInt(value, lo, 64) - lo) / (64 - lo || 1)) * 100
  return (
    <div className="field">
      <div className="label-row">
        <label className="label" htmlFor={`${p}-cap-range`}>Participant cap</label>
        {min > 2 && <Hint about="the cap">Can’t go below the {min} current members.</Hint>}
      </div>
      <div className="cap-row">
        <input
          type="range" id={`${p}-cap-range`} min={lo} max={64} step={1} value={clampInt(value, lo, 64)}
          style={{ '--fill': `${fill}%` } as CSSProperties} onChange={(e) => onChange(Number(e.target.value))}
        />
        <div className="input-unit">
          <label className="sr" htmlFor={`${p}-cap`}>Participant cap, number</label>
          <NumInput id={`${p}-cap`} value={value} lo={lo} hi={64} onChange={onChange} /><span className="unit">people</span>
        </div>
      </div>
    </div>
  )
}
