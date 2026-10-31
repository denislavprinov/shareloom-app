import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

export interface SegmentedOption<T> {
  value: T
  label: ReactNode
}

interface SegmentedProps<T> {
  /** Accessible name of the group. */
  label: string
  value: T
  options: SegmentedOption<T>[]
  onChange: (value: T) => void
  className?: string
  disabled?: boolean
}

/** Toggle buttons over a glass thumb that slides under the pressed one. */
export function Segmented<T extends string | number>({ label, value, options, onChange, className, disabled }: SegmentedProps<T>) {
  const groupRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLSpanElement>(null)
  const [ready, setReady] = useState(false)

  useLayoutEffect(() => placeThumb(groupRef.current, thumbRef.current), [value])

  useEffect(() => {
    const group = groupRef.current
    if (!group) return
    const place = () => placeThumb(group, thumbRef.current)
    // Buttons change width when the web font arrives or a breakpoint changes their padding.
    const observer = new ResizeObserver(place)
    observer.observe(group)
    // The thumb only slides once it has found its first place, so it doesn't sweep in on load.
    let raf = 0
    let disposed = false
    document.fonts.ready.then(() => {
      if (disposed) return
      place()
      raf = requestAnimationFrame(() => setReady(true))
    })
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [])

  return (
    <div
      ref={groupRef}
      className={['seg', className, ready && 'is-ready'].filter(Boolean).join(' ')}
      role="group"
      aria-label={label}
    >
      <span className="seg__thumb" ref={thumbRef} aria-hidden="true" />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function placeThumb(group: HTMLElement | null, thumb: HTMLElement | null) {
  const on = group?.querySelector<HTMLElement>('button[aria-pressed="true"]')
  if (!on || !thumb) return
  thumb.style.width = `${on.offsetWidth}px`
  thumb.style.transform = `translateX(${on.offsetLeft}px)`
}
