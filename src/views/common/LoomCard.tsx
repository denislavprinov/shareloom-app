import type { CatalogueModel } from '../../catalogue/catalogue'
import type { CardKind, CardView } from '../../checks/fit'
import { gte, tenths } from '../../checks/memory'
import { threadOf } from '../../components/art'
import { DotNumeral } from '../../components/DotNumeral'
import { DotProgress } from '../../components/DotProgress'
import { Icon, type IconName } from '../../components/Icon'
import { MChip } from '../../components/MChip'
import { Pill, type PillKind } from '../../components/Pill'
import { Seats } from '../../components/Seats'
import { isSplit } from '../../data/layout'
import { givenTotalGB } from '../../data/looms'
import type { LoomDoc } from '../../data/types'
import { gbText } from './format'
import { netLabel, VisTag } from './parts'

/** What a card shows: a loom, or the Create view's draft (no ID yet). */
export type CardLoom = Pick<LoomDoc, 'name' | 'description' | 'network' | 'layout' | 'visibility' | 'cap' | 'memberCount' | 'givenTotalTenths' | 'ownerName'>

type CardModel = Pick<CatalogueModel, 'id' | 'name' | 'memoryGB'>

const CAPACITY_DOTS = 34

const PILL: Record<CardKind, { kind: PillKind; icon?: IconName }> = {
  member: { kind: 'member' },
  requested: { kind: 'sent' },
  'no-fit': { kind: 'below', icon: 'x' },
  'no-disk': { kind: 'below', icon: 'x' },
  full: { kind: 'full', icon: 'users' },
  // The same steel as Full, but no seats icon: nothing here is about seats, and nothing has passed yet.
  'little-free': { kind: 'full' },
  free: { kind: 'ok', icon: 'check' },
  fits: { kind: 'ok', icon: 'check' },
}

function Capacity({ loom, model }: { loom: CardLoom; model: CardModel }) {
  if (!isSplit(loom)) {
    return <div className="capacity"><div className="legend"><span>A full copy on each machine</span><span>{gbText(model.memoryGB)} GB</span></div></div>
  }
  const given = givenTotalGB(loom)
  return (
    <div className="capacity">
      <DotProgress value={given} max={model.memoryGB} dots={CAPACITY_DOTS} light />
      <div className="legend">
        <span>{gbText(given)} of {gbText(model.memoryGB)} GB given</span>
        <span>{gte(given, model.memoryGB) ? 'Has enough' : `${gbText(tenths(model.memoryGB - given))} GB to go`}</span>
      </div>
    </div>
  )
}

/** The button a card's state offers; its `.sr` says what about to a screen reader. */
function Action({ state, loom, model, onAction }: { state: CardView; loom: CardLoom; model: CardModel; onAction?: () => void }) {
  const button = (word: string, about: string) => (
    <button type="button" className={`btn btn--s ${word === 'Join' ? 'btn--ink' : 'btn--line'}`} onClick={onAction}>
      {word}{' '}<span className="sr">{about}</span>
    </button>
  )
  switch (state.action) {
    case 'join': return button('Join', loom.name)
    case 'open': return button('Open', loom.name)
    case 'view': return button('View', `request to ${loom.name}`)
    case 'why': return button('Why', state.kind === 'no-disk' ? `${model.name} won’t fit on this disk` : `a copy of ${model.name} won’t fit`)
    default: return null
  }
}

/**
 * A loom's card, as in Discover. `preview` is the Create view's live card: placeholders, a note in place of the pill
 * (only the machine looking at a card knows what it can give) and a static Join.
 */
export function LoomCard({ loom, model, state, onAction, preview = false }: {
  loom: CardLoom; model: CardModel; state: CardView; onAction?: () => void; preview?: boolean
}) {
  const thread = threadOf(model.id)
  const pill = PILL[state.kind]
  return (
    <article className={thread === null ? 'lc' : `lc t${thread}`}>
      <header className="lc__top">
        <div>
          <h3 className="lc__name">{loom.name || <span className="placeholder">Name your loom</span>}</h3>
          <p className="lc__desc">{loom.description || <span className="placeholder">One line on what it’s for</span>}</p>
        </div>
        <span className="lc__tags">
          <span className="tag">{netLabel(loom, false)}</span>
          {loom.visibility === 'private' && <VisTag visibility="private" />}
        </span>
      </header>
      <div className="lc__meta"><MChip model={model} /><span>{loom.ownerName}</span></div>
      <div className="lc__mid">
        <span className="itile itile--t" aria-hidden="true"><Icon name="looms" size={24} bold /></span>
        <div className="lc__seats">
          <span className="sr">Members </span>
          <DotNumeral value={loom.memberCount} of={loom.cap} size="m" />
          <Seats count={loom.memberCount} cap={loom.cap} />
        </div>
      </div>
      <Capacity loom={loom} model={model} />
      <footer className="lc__foot">
        {preview ? (
          <>
            <span className="hint">{state.text}</span>
            <span className="btn btn--ink btn--s is-static" aria-hidden="true">Join</span>
          </>
        ) : (
          <>
            <Pill kind={pill.kind}>{pill.icon && <Icon name={pill.icon} size={15} bold={pill.icon !== 'users'} />}{state.text}</Pill>
            <Action state={state} loom={loom} model={model} onAction={onAction} />
          </>
        )}
      </footer>
    </article>
  )
}
