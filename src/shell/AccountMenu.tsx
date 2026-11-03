import { getVersion } from '@tauri-apps/api/app'
import { signOut } from 'firebase/auth'
import { useEffect, useId, useRef, useState } from 'react'
import { initialsOf } from '../auth/displayName'
import { auth } from '../lib/firebase'
import { checkForUpdates, type UpdaterState } from '../update/updater'
import { useUpdater } from '../update/useUpdater'
import { stopRuntime } from '../views/common/background'
import { useSession } from './session'

/** Signs out, then stops what the core runs for this account (the next sign-in pushes its own looms). */
function signOutHere(): void {
  signOut(auth).then(
    () => stopRuntime().catch((e: unknown) => console.warn('Stopping the runtime failed', e)),
    (e: unknown) => console.warn('Signing out failed', e),
  )
}

/** The menu's update line; empty while nothing is worth saying. */
function updateStatus(s: UpdaterState): string {
  switch (s.kind) {
    case 'checking':
      return 'Checking for updates…'
    case 'up-to-date':
      return 'You’re up to date'
    case 'downloading':
      return s.percent === null ? `Downloading ${s.version}…` : `Downloading ${s.version}… ${s.percent}%`
    case 'error':
      return s.message
    default:
      return ''
  }
}

/**
 * The account button (initials only: name and email are in the menu) and its menu: a disclosure, not an ARIA menu.
 * Escape or a click outside closes it and returns focus to the button (a click that focused something else keeps
 * that focus).
 */
export function AccountMenu() {
  const { user, displayName } = useSession()
  const updater = useUpdater()
  const [open, setOpen] = useState(false)
  const [version, setVersion] = useState<string | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const chipRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const checkBusy = updater.kind === 'checking' || updater.kind === 'downloading' || updater.kind === 'installing'

  useEffect(() => {
    let live = true
    getVersion().then(
      (v) => {
        if (live) setVersion(v)
      },
      () => {}, // outside Tauri: no version line
    )
    return () => {
      live = false
    }
  }, [])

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
    <div className="acct-wrap" ref={wrapRef}>
      <button
        type="button"
        className="acct"
        ref={chipRef}
        aria-label={`Account: ${displayName}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        {initialsOf(displayName)}
      </button>
      <div className="amenu" id={panelId} hidden={!open}>
        <div className="who">
          <span className="av av--0" aria-hidden="true">{initialsOf(displayName)}</span>
          <span className="who__t">
            <span className="who__n">{displayName}</span>
            <span className="who__s">{user.email}</span>
          </span>
        </div>
        {version && <p className="hint">{`Version ${version}`}</p>}
        <button
          type="button"
          aria-disabled={checkBusy}
          onClick={() => {
            if (!checkBusy) void checkForUpdates({ manual: true })
          }}
        >
          Check for updates
        </button>
        <p className="hint" aria-live="polite">
          {updateStatus(updater)}
        </p>
        <button type="button" onClick={signOutHere}>
          Sign out
        </button>
      </div>
    </div>
  )
}
