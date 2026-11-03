// The card under Create's preview: what the owner's amount leaves for members to bring.
import type { CatalogueModel } from '../../catalogue/catalogue'
import { capacityNote } from '../../checks/give'
import { tenths } from '../../checks/memory'
import { threadOf } from '../../components/art'
import { Segs } from '../../components/Segs'
import type { Layout } from '../../data/types'
import { gbText } from '../common/format'
import { Hint } from '../common/Hint'

export function Capacity({ layout, model, giveGB, cap }: {
  layout: Layout; model: Pick<CatalogueModel, 'id' | 'memoryGB'>; giveGB: number; cap: number
}) {
  const split = layout === 'split'
  const left = Math.max(0, tenths(model.memoryGB - giveGB))
  const thread = threadOf(model.id)
  return (
    <section className={thread === null ? 'card capacity' : `card capacity t${thread}`}>
      <p className="capacity__t">
        {split ? `${gbText(giveGB)} of ${gbText(model.memoryGB)} GB given` : 'A full copy on every machine'}{' '}
        <Hint about="how this is counted">Members bring what they choose. Nothing checks that the seats add up to the model.</Hint>
      </p>
      {split && (
        <Segs
          ariaLabel={left > 0 ? `You ${gbText(giveGB)} GB, still needed ${gbText(left)} GB` : `You ${gbText(giveGB)} GB`}
          items={[
            { key: 'you', label: 'You', gb: giveGB, kind: 'you' },
            { key: 'left', label: 'Still needed', gb: left, kind: 'free' },
          ]}
        />
      )}
      <p className="hint">{capacityNote({ layout, giveGB, memoryGB: model.memoryGB, cap })}</p>
      {split && <p className="hint">Seats don’t promise memory. If every seat is taken and it’s still short, raise the cap or remove a small giver.</p>}
    </section>
  )
}
