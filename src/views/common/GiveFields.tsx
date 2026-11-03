// "What you give": the memory and compute a person offers before they join or create a loom. The form holds the values.
import type { ReactNode } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { computeName, feelsSlowAboveGB, freeGB, fullCopyFits, memoryBounds, sharePercent } from '../../checks/give'
import { gte, tenths } from '../../checks/memory'
import { gbText } from '../../checks/text'
import { Ruler } from '../../components/Ruler'
import type { Layout, MachineSnapshot } from '../../data/types'
import { Hint } from './Hint'

interface GiveFieldsProps {
  layout: Layout
  model: Pick<CatalogueModel, 'name' | 'memoryGB'>
  machine: MachineSnapshot
  limitGB: number
  otherLoomsGB: number
  memoryGB: number
  computePct: number
  suggestion: { gb: number; text: string } | null
  thread: number | null
  hintQ: string
  onMemory: (v: number) => void
  onCompute: (v: number) => void
  /** What the amounts add up to, in the same card under the sliders. */
  children?: ReactNode
}

const gb = (x: number) => `${gbText(x)} GB`
/** `a > b` in whole tenths of a GB. */
const above = (a: number, b: number) => !gte(b, a)

const WAITS = 'This loom waits until you pause one.'

/** The stop the slider sits on: the amount's own, or the last one under it when the amount is between stops. */
function stopAt(stops: number[], amount: number): number {
  return Math.max(0, stops.findLastIndex((stop) => gte(amount, stop)))
}

/** Where `free` falls among the stops, as a fractional index; none when it's outside them. */
function tickAt(stops: number[], free: number): number | undefined {
  const last = stops.length - 1
  if (free === stops[last]) return last
  const i = stops.findIndex((stop, n) => n < last && stop <= free && free < stops[n + 1])
  return i === -1 ? undefined : i + (free - stops[i]) / (stops[i + 1] - stops[i])
}

const Warn = ({ text }: { text: string }) => <p className="hint hint--warn">{text}</p>

/** The warning for a machine with no GPU; `slowGB` is null with one. */
function SlowWarn({ amount, slowGB }: { amount: number; slowGB: number | null }) {
  return slowGB !== null && above(amount, slowGB) ? <Warn text={`Above ${gb(slowGB)} this machine may feel slow.`} /> : null
}

function SplitMemory({ model, limitGB, otherLoomsGB, memoryGB, suggestion, slowGB, onMemory }: Pick<
  GiveFieldsProps, 'model' | 'limitGB' | 'otherLoomsGB' | 'memoryGB' | 'suggestion' | 'onMemory'
> & { slowGB: number | null }) {
  const { min, max, stops, ok } = memoryBounds({ limitGB, memoryGB: model.memoryGB })
  if (!ok) {
    return (
      <div className="field">
        <span className="label">Memory to give</span>
        <Warn text="This machine can’t give 1 GB" />
      </div>
    )
  }
  const free = freeGB(limitGB, otherLoomsGB)
  const others = `Other looms take ${gbText(otherLoomsGB)} of ${gb(limitGB)}.`
  const showSlowNote = slowGB !== null && above(max, slowGB) && !above(memoryGB, slowGB)
  return (
    <div className="field">
      <Ruler
        label="Memory to give" value={stopAt(stops, memoryGB)} min={0} max={stops.length - 1} step={1}
        valueText={gb(memoryGB)} tick={tickAt(stops, free)}
        hint={`That’s ${sharePercent(memoryGB, model.memoryGB)}% of what ${model.name} needs.`}
        onChange={(i) => onMemory(stops[i])}
      />
      {above(memoryGB, free)
        // Under the 1 GB floor every amount waits, so "Past 0.5 GB" would name an amount nobody can pick.
        ? <Warn text={`${others} ${above(min, free) ? WAITS : `Past ${gb(free)} this loom waits until you pause one.`}`} />
        : <p className="hint">{gb(free)} is free now.{otherLoomsGB > 0 && ` ${others}`}</p>}
      {showSlowNote && <p className="hint">Up to {gb(limitGB)}, 80% of its RAM. Above {gb(slowGB)} this machine may feel slow.</p>}
      <SlowWarn amount={memoryGB} slowGB={slowGB} />
      {suggestion && tenths(suggestion.gb) !== tenths(memoryGB) && (
        <div className="row row--between">
          <span className="hint">{suggestion.text}</span>
          <button type="button" className="btn btn--line btn--s" onClick={() => onMemory(suggestion.gb)}>Use</button>
        </div>
      )}
    </div>
  )
}

function CopiesMemory({ model, limitGB, otherLoomsGB, slowGB }: Pick<
  GiveFieldsProps, 'model' | 'limitGB' | 'otherLoomsGB'
> & { slowGB: number | null }) {
  const fits = fullCopyFits(limitGB, model.memoryGB)
  const waits = above(model.memoryGB, freeGB(limitGB, otherLoomsGB))
  return (
    <div className="field">
      <div className="rulerf__top"><span className="label">Memory to give</span><span className="rulerf__v">{gb(model.memoryGB)}</span></div>
      <p className="hint">A full copy always takes {gb(model.memoryGB)}.</p>
      {!fits && <Warn text={`A full copy takes ${gb(model.memoryGB)} and this machine can use ${gb(limitGB)}. Use Split.`} />}
      {fits && waits && <Warn text={`Other looms take ${gbText(otherLoomsGB)} of ${gb(limitGB)}. ${WAITS}`} />}
      {fits && <SlowWarn amount={model.memoryGB} slowGB={slowGB} />}
    </div>
  )
}

export function GiveFields({ layout, model, machine, limitGB, otherLoomsGB, memoryGB, computePct, suggestion, thread, hintQ, onMemory, onCompute, children }: GiveFieldsProps) {
  const compute = computeName(machine)
  const slowGB = compute === 'CPU' ? feelsSlowAboveGB(machine.ramGB) : null
  const whose = compute === 'GPU' ? `${machine.gpuModel}.` : `Of ${machine.cpuCores} cores.`
  return (
    <section className={thread === null ? 'card form' : `card form t${thread}`}>
      <div className="chead" style={{ margin: 0 }}>
        <div className="chead__t">
          <h2 className="h">What you give</h2>
          <Hint about="what you give">{hintQ}</Hint>
        </div>
        <span className="hint">{machine.name} · {machine.cpuModel}, {gb(machine.ramGB)}</span>
      </div>
      <div className="cfg__grid">
        {layout === 'split'
          ? <SplitMemory {...{ model, limitGB, otherLoomsGB, memoryGB, suggestion, slowGB, onMemory }} />
          : <CopiesMemory {...{ model, limitGB, otherLoomsGB, slowGB }} />}
        <Ruler
          label={<>{compute} to give<Hint about={`the ${compute} you give`}>Shareloom never uses more of the GPU than this. On a machine with no GPU this is the CPU.</Hint></>}
          value={computePct} min={10} max={100} step={5} valueText={`${computePct}%`}
          hint={`${whose} Lower is easier on this machine, slower for the loom.`}
          onChange={onCompute}
        />
      </div>
      {children}
    </section>
  )
}
