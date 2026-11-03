import type { ReactNode } from 'react'
import { artUrl, threadOf, type ArtName } from './art'

interface PageProps {
  art: ArtName
  /** Puts the model's thread on the hero and the sheet, for everything in them that draws in `--t`. */
  modelId?: string
  depth?: 'flush' | 'default' | 'deep'
  eyebrow?: ReactNode
  title: string
  titleSecond?: string
  titleSize?: 'l' | 'm'
  /** Keeps a large title's two parts on one line, as `m` always does. */
  titleOneLine?: boolean
  /** The `.row` of chips and tags under the title. */
  chips?: ReactNode
  side?: ReactNode
  foot?: ReactNode
  children: ReactNode
}

const HERO_DEPTH = { flush: ' hero--flush', default: '', deep: ' hero--deep' }
const SHEET_DEPTH = { flush: ' sheet--flat', default: '', deep: ' sheet--deep' }

/** The dark hero and the pale sheet over it, as one. It owns the view's h1, which route changes focus. */
export function Page({ art, modelId, depth = 'default', eyebrow, title, titleSecond, titleSize = 'l', titleOneLine, chips, side, foot, children }: PageProps) {
  const thread = modelId === undefined ? null : threadOf(modelId)
  const threadClass = thread === null ? '' : ` t${thread}`
  return (
    <>
      <section className={`hero${HERO_DEPTH[depth]}${threadClass}`}>
        <img className="hero__art" src={artUrl(art)} alt="" />
        <div className="hero__scrim" />
        <div className="hero__body">
          <div className="hero__main">
            {eyebrow && <p className="eyebrow">{eyebrow}</p>}
            <h1 className={titleSize === 'm' ? 'display display--m' : 'display'} tabIndex={-1}>
              {title}
              {titleSecond && (
                <>
                  {/* A real space, so the accessible name doesn't run the two lines together. */}
                  {' '}
                  {titleSize === 'l' && !titleOneLine && <br />}
                  <span className="dim">{titleSecond}</span>
                </>
              )}
            </h1>
            {chips && <div className="row">{chips}</div>}
          </div>
          {side && <div className="hero__side">{side}</div>}
        </div>
        {foot && <div className="hero__foot">{foot}</div>}
      </section>
      <div className={`sheet${SHEET_DEPTH[depth]}${threadClass}`}>{children}</div>
    </>
  )
}
