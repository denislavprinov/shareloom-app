import type { CSSProperties, ReactNode } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import type { CardState } from '../../checks/evaluate'
import type { LoomDoc } from '../../data/types'
import { MembersMeter, ModelChip, NetChip, ReqList, StateBadge, VisTag } from './parts'
import { threadVar } from './threads'

/** What a card shows: a loom, or the Create view's draft (no ID yet). */
export type CardLoom = Pick<LoomDoc, 'name' | 'description' | 'network' | 'visibility' | 'cap' | 'memberCount' | 'minimums' | 'ownerName'>

const PREVIEW_STATE: CardState = { kind: 'qualify', text: 'You qualify', shortGroups: [] }

/**
 * A loom's card, as in Discover: qualify and unknown offer Join, requested View, member Open, below
 * and full nothing. `preview` is the Create view's live card: placeholders and a static Join.
 */
export function LoomCard({ loom, model, state, onAction, preview = false }: {
  loom: CardLoom; model: Pick<CatalogueModel, 'id' | 'name'>; state: CardState; onAction?: () => void; preview?: boolean
}) {
  const st = preview ? PREVIEW_STATE : state
  let action: ReactNode = null
  if (preview) action = <span className="btn btn--dark btn--sm is-static" aria-hidden="true">Join</span>
  else if (st.kind === 'qualify' || st.kind === 'unknown') {
    action = <button type="button" className="btn btn--dark btn--sm" onClick={onAction}>Join{' '}<span className="sr">{loom.name}</span></button>
  } else if (st.kind === 'requested') {
    action = <button type="button" className="btn btn--glass btn--sm" onClick={onAction}>View{' '}<span className="sr">request to {loom.name}</span></button>
  } else if (st.kind === 'member') {
    action = <button type="button" className="btn btn--glass btn--sm" onClick={onAction}>Open{' '}<span className="sr">{loom.name}</span></button>
  }
  return (
    <article className="card glass" style={{ '--c': threadVar(model.id) } as CSSProperties}>
      <span className="braid" aria-hidden="true" />
      <div>
        <div className="card__head">
          <h3 className="card__name">{loom.name || <span className="placeholder">Name your loom</span>}</h3>
          <span className="card__tags"><NetChip network={loom.network} />{loom.visibility === 'private' && <VisTag visibility="private" />}</span>
        </div>
        <p className="card__desc">{loom.description || <span className="placeholder">One line on what it’s for</span>}</p>
      </div>
      <div className="card__meta"><ModelChip model={model} /><span>{loom.ownerName}</span></div>
      <MembersMeter count={loom.memberCount} cap={loom.cap} />
      <ReqList minimums={loom.minimums} network={loom.network} shortGroups={st.shortGroups} />
      <footer className="card__foot"><StateBadge state={st} />{action}</footer>
    </article>
  )
}
