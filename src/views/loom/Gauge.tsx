import type { ReactNode } from 'react'

/** Degrees either side of straight up. */
const HALF_ARC = 80
const TICK_RADIUS = 150
const AVATAR_RADIUS = 177
/** The arc's centre inside `.gauge`: half its 340 px width, and `.gauge__t`'s top. */
const CENTRE_X = 170
const CENTRE_Y = 200

interface GaugeProps {
  layerCount: number
  ticks: { kind: 'head' | 'you' | 'alt' | 'plain' }[]
  /** `index`: the layer the avatar sits over, the middle of its range, so it can end in .5. `tone`: its `.av--N`. */
  avatars: { key: string; initials: string; title: string; index: number; tone: number }[]
  centre: ReactNode
  ariaLabel: string
}

/** The lan split: one tick per layer on an arc, each holder's avatar over its range, what this machine holds in the middle. */
export function Gauge({ layerCount, ticks, avatars, centre, ariaLabel }: GaugeProps) {
  const angleAt = (layer: number) => (layerCount > 1 ? -HALF_ARC + (layer * 2 * HALF_ARC) / (layerCount - 1) : 0)
  return (
    <div className="gauge" role="img" aria-label={ariaLabel}>
      {ticks.map((tick, layer) => (
        <i
          key={layer}
          className={tick.kind === 'plain' ? 'gauge__t' : `gauge__t ${tick.kind}`}
          style={{ transform: `rotate(${angleAt(layer).toFixed(2)}deg) translateY(-${TICK_RADIUS}px)` }}
        />
      ))}
      {avatars.map((a) => {
        const radians = (angleAt(a.index) * Math.PI) / 180
        return (
          <span
            key={a.key}
            className={`av av--${a.tone} gauge__a`}
            title={a.title}
            style={{ left: `${(CENTRE_X + AVATAR_RADIUS * Math.sin(radians)).toFixed(1)}px`, top: `${(CENTRE_Y - AVATAR_RADIUS * Math.cos(radians)).toFixed(1)}px` }}
          >
            {a.initials}
          </span>
        )
      })}
      <div className="gauge__c">{centre}</div>
    </div>
  )
}
