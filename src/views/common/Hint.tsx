import { useEffect, useId, useRef, type ReactNode } from 'react'

/** An info hint: a "?" button described by a visually hidden tooltip; `HintLayer` shows it. */
export function Hint({ about, children }: { about: string; children: ReactNode }) {
  const id = useId()
  return (
    <span className="tip">
      <button type="button" className="tip__btn q" aria-label={`About ${about}`} aria-describedby={id}>?</button>
      <span className="sr" role="tooltip" id={id}>{children}</span>
    </span>
  )
}

/**
 * The one floating tooltip, positioned in the viewport, for every hint. Shows on pointer over or
 * focus; hides on pointer out (after 140 ms, so the pointer can reach it), blur, Escape and scroll.
 * Mounted once, beside the shell. React renders it empty; the listeners write its text.
 */
export function HintLayer() {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const floating = ref.current
    if (!floating) return
    let hideTimer = 0

    const show = (btn: Element) => {
      clearTimeout(hideTimer)
      const describedBy = btn.getAttribute('aria-describedby')
      const text = describedBy ? document.getElementById(describedBy)?.textContent : null
      if (!text) return
      floating.textContent = text
      floating.hidden = false
      const r = btn.getBoundingClientRect()
      const w = floating.offsetWidth
      const h = floating.offsetHeight
      const x = Math.min(Math.max(r.left + r.width / 2 - w / 2, 8), innerWidth - w - 8)
      const y = r.top - h - 8 >= 8 ? r.top - h - 8 : r.bottom + 8
      floating.style.left = `${x}px`
      floating.style.top = `${y}px`
    }
    const hide = (now: boolean) => {
      clearTimeout(hideTimer)
      if (now) floating.hidden = true
      else hideTimer = window.setTimeout(() => { floating.hidden = true }, 140)
    }
    const tipButton = (t: EventTarget | null) => (t instanceof Element ? t.closest('.tip__btn') : null)

    const onOver = (e: PointerEvent) => {
      const b = tipButton(e.target)
      if (b) show(b)
      else if (e.target === floating) clearTimeout(hideTimer)
    }
    const onOut = (e: PointerEvent) => {
      if (tipButton(e.target) || e.target === floating) hide(false)
    }
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Element && e.target.matches('.tip__btn')) show(e.target)
    }
    const onFocusOut = (e: FocusEvent) => {
      if (e.target instanceof Element && e.target.matches('.tip__btn')) hide(true)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide(true)
    }
    const onScroll = () => hide(true)

    document.addEventListener('pointerover', onOver)
    document.addEventListener('pointerout', onOut)
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, { passive: true, capture: true })
    return () => {
      clearTimeout(hideTimer)
      document.removeEventListener('pointerover', onOver)
      document.removeEventListener('pointerout', onOut)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, { capture: true })
    }
  }, [])

  return <div ref={ref} className="floating-tip" id="floating-tip" aria-hidden="true" hidden />
}
