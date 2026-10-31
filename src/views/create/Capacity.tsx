// Whether a draft's minimums hold its model: the mockup's capacityHtml() and internetCapacityHtml().
import type { CatalogueModel } from '../../catalogue/catalogue'
import { gte, meetsMemoryFloor, memoryFloor, minimumUsableGB } from '../../checks/memory'
import { Icon } from '../../components/Icon'
import type { NewLoom } from '../../data/looms'
import { gbText } from '../common/format'
import { Hint } from '../common/Hint'
import { clampInt, clampMinimums } from '../common/MinimumsFields'
import { Meter } from '../common/parts'

const MAX_GB = { vramGB: 192, ramGB: 1024 }
const MAX_CAP = 64

type CapacityDraft = Pick<NewLoom, 'network' | 'layout' | 'cap' | 'minimums'>
type CapacityModel = Pick<CatalogueModel, 'name' | 'memoryGB'>

/**
 * Internet copies: every member holds the whole model, so the minimum must cover it (`fix` is the "Set minimum to
 * N GB" value, null when it is fine or past the field's maximum). Lan and internet split: `cap` members at the
 * minimum hold it together; a split internet loom starts at 2 members at least. Counts the values Create sends:
 * whole numbers, clamped.
 */
// oxlint-disable-next-line react/only-export-components
export function capacity(draft: CapacityDraft, model: CapacityModel): {
  ok: boolean; per: number; title: string; legend: [string, string]; fix: number | null; hint: string
} {
  const min = clampMinimums(draft.minimums, draft.network)
  const per = minimumUsableGB(min)
  const need = gbText(model.memoryGB)
  if (draft.network === 'internet' && draft.layout === 'copies') {
    const ok = meetsMemoryFloor(min, model.memoryGB)
    const floor = memoryFloor(min.gpu, model.memoryGB)
    const fixable = floor.gb <= MAX_GB[floor.field]
    return {
      ok, per,
      title: ok ? `Every member holds ${model.name}` : `Members can’t hold ${model.name}`,
      legend: [`Needs ~${need} GB each`, `Minimum counts ${gbText(per)} GB`],
      fix: ok || !fixable ? null : floor.gb,
      hint: ok ? 'A full copy on every machine' : fixable ? '' : 'Needs more than one machine. Use Split.',
    }
  }
  const cap = clampInt(draft.cap, 2, MAX_CAP)
  const ok = gte(cap * per, model.memoryGB)
  // Whole tenths of a GB: 270 / 96 → 3. A split internet loom serves on 2 machines at least.
  const floorMembers = draft.network === 'internet' ? 2 : 1
  const n = Math.max(floorMembers, Math.ceil(Math.round(model.memoryGB * 10) / Math.round(per * 10)))
  return {
    ok, per,
    title: ok ? `Holds ${model.name}` : `Can’t hold ${model.name}`,
    legend: [`Needs ~${need} GB`, `${cap} × ${gbText(per)} = ${gbText(cap * per)} GB`],
    fix: null,
    hint: ok ? `Starts at ${n} ${n === 1 ? 'member' : 'members'}`
      : n <= MAX_CAP ? `Raise the cap to ${n} or the minimums` : 'Raise the memory minimums',
  }
}

/** The capacity block under the preview card; `onFix` gets the "Set minimum to N GB" value. */
export function Capacity({ draft, model, onFix }: { draft: CapacityDraft; model: CapacityModel; onFix: (gb: number) => void }) {
  const c = capacity(draft, model)
  const fix = c.fix
  const copies = draft.network === 'internet' && draft.layout === 'copies'
  const total = clampInt(draft.cap, 2, MAX_CAP) * c.per
  return (
    <div className={`capacity ${c.ok ? 'is-ok' : 'is-short'}`}>
      <p className="capacity__title">
        <Icon name={c.ok ? 'check' : 'x'} size={16} />{c.title}{' '}
        <Hint about="how this is counted">
          {copies
            ? 'Macs count 75% of memory, other machines 60% of RAM or all of their VRAM.'
            : `Counts ${gbText(c.per)} GB per member at the full cap: all of a VRAM minimum, else 60% of the RAM minimum.`}
        </Hint>
      </p>
      {copies ? <Meter value={c.per} max={model.memoryGB} /> : <Meter value={c.ok ? model.memoryGB : 1} max={c.ok ? total : 1} />}
      <div className="capacity__legend"><span>{c.legend[0]}</span><span>{c.legend[1]}</span></div>
      {fix !== null && (
        <button type="button" className="btn btn--glass btn--sm" onClick={() => onFix(fix)}>{`Set minimum to ${fix} GB`}</button>
      )}
      {c.hint && <p className="hint">{c.hint}</p>}
    </div>
  )
}
