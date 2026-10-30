// The signed-in session: the Firebase user, the name to show, and this machine's identity.
import type { User } from 'firebase/auth'
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { displayNameOf } from '../auth/displayName'
import { reconcileAcl } from '../data/acl'
import { ensureUserDoc } from '../data/users'
import { machineIdentity, type MachineIdentity } from '../ipc/commands'

export interface Session { user: User; displayName: string; identity: MachineIdentity | null }

const SessionContext = createContext<Session | null>(null)

const warn = (what: string) => (e: unknown) => console.warn(`${what} failed`, e)

/** On mount, once per uid, it ensures the user doc, loads the machine identity and repairs `/acl`. */
export function SessionProvider({ user, children }: { user: User; children: ReactNode }) {
  const displayName = displayNameOf(user)
  const [identity, setIdentity] = useState<MachineIdentity | null>(null)
  // The ref outlives StrictMode's second effect run, so each uid starts this once.
  const startedFor = useRef<string | null>(null)
  const uid = user.uid

  useEffect(() => {
    if (startedFor.current === uid) return
    startedFor.current = uid
    ensureUserDoc(uid, displayName).catch(warn('Creating the user doc'))
    machineIdentity().then(setIdentity, warn('Loading the machine identity'))
    reconcileAcl(uid).then((report) => {
      if (report.failed.length > 0) console.warn('Reconciling /acl left looms unrepaired', report.failed)
    }, warn('Reconciling /acl'))
  }, [uid, displayName])

  const session = useMemo(() => ({ user, displayName, identity }), [user, displayName, identity])
  return <SessionContext value={session}>{children}</SessionContext>
}

// The hook lives beside its provider (Plan 2 imports both from here); editing it reloads the page.
// oxlint-disable-next-line react/only-export-components
export function useSession(): Session {
  const session = useContext(SessionContext)
  if (!session) throw new Error('useSession must be used inside SessionProvider')
  return session
}
