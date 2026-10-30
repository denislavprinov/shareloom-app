import { signOut } from 'firebase/auth'
import { useEffect, useId, useRef, useState } from 'react'
import { initialsOf } from '../auth/displayName'
import { auth } from '../lib/firebase'
import { useSession } from './session'

/**
 * The account chip and its menu: a disclosure, not an ARIA menu. Escape or a click outside closes it
 * and returns focus to the chip (a click that focused something else keeps that focus).
 */
export function AccountMenu() {
  const { user, displayName } = useSession()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const chipRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()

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
    <div className="account-wrap" ref={wrapRef}>
      <button
        type="button"
        className="account glass glass--chip"
        ref={chipRef}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="avatar" aria-hidden="true">{initialsOf(displayName)}</span>
        <span className="account__text">
          <b>{displayName}</b>
          <span>{user.email}</span>
        </span>
      </button>
      <div className="account-menu glass" id={panelId} hidden={!open}>
        <button type="button" onClick={() => signOut(auth).catch((e) => console.warn('Signing out failed', e))}>
          Sign out
        </button>
      </div>
    </div>
  )
}
