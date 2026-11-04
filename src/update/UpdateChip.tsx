import { useEffect, useId, useRef, useState } from 'react'
import { Icon } from '../components/Icon'
import { useLooms } from '../views/common/LoomsContext'
import { restartToUpdate } from './updater'
import { useUpdater } from './useUpdater'

const restart = () => {
  void restartToUpdate()
}

/** The top bar's chip for a downloaded update, shown only while it is ready. */
export function UpdateChip() {
  const state = useUpdater()
  if (state.kind !== 'ready') return null
  return <ReadyChip version={state.version} />
}

/**
 * Reads the looms only when ready, so the chip mounts outside a LoomsProvider while idle. A disclosure, as the account
 * menu is: Escape or a click outside closes it and returns focus to the chip (a click that focused something else
 * keeps that focus). Below 1085 px the chip is icon-only, so its name is a label.
 */
function ReadyChip({ version }: { version: string }) {
  const { mine } = useLooms()
  const pauses = mine.some((l) => l.runtime?.state === 'serving' || l.runtime?.state === 'loading')
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const chipRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const ready = `Version ${version} is ready`

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      chipRef.current?.focus()
    }
    const onClick = (e: MouseEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return
      setOpen(false)
      if (document.activeElement === document.body) chipRef.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('click', onClick)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onClick)
    }
  }, [open])

  return (
    <div className="upwrap" ref={wrapRef}>
      <button
        type="button"
        className="upchip"
        ref={chipRef}
        aria-label={ready}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="refresh" size={15} bold />
        <span className="upchip__t">{ready}</span>
      </button>
      <div className="upfull gl on-dark" id={panelId} hidden={!open}>
        <b>{ready}</b>
        {pauses && <p className="hint">Your looms pause while Shareloom restarts.</p>}
        <button type="button" className="btn btn--volt btn--s" onClick={restart}>
          Restart to update
        </button>
      </div>
    </div>
  )
}
