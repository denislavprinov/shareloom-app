import type { User } from 'firebase/auth'
import { useEffect, useRef } from 'react'
import { startUpdateChecks } from '../update/updater'
import { Announcer } from '../views/common/announce'
import { BackgroundSync } from '../views/common/background'
import { HintLayer } from '../views/common/Hint'
import { LoomsProvider, useLooms } from '../views/common/LoomsContext'
import { MachineProvider, useMachine } from '../views/common/MachineContext'
import { useRoute } from './router'
import { ROUTES } from './routes'
import { SessionProvider, useSession } from './session'
import { TopBar } from './TopBar'

/** Signed in: the session, then this machine and the person's looms, the background work and the window shell. */
export function SignedInShell({ user }: { user: User }) {
  return (
    <SessionProvider user={user}>
      <Providers />
    </SessionProvider>
  )
}

function Providers() {
  const { user, identity } = useSession()
  return (
    <MachineProvider uid={user.uid}>
      <LoomsProvider uid={user.uid} machineId={identity?.machineId ?? null}>
        <BackgroundSync />
        <HintLayer />
        <Announcer />
        <Shell />
      </LoomsProvider>
    </MachineProvider>
  )
}

function Shell() {
  const { user } = useSession()
  const { ready, mine, pendingTotal } = useLooms()
  const { probe } = useMachine()
  const route = useRoute()
  const { title, component: View } = ROUTES[route.name]
  const mainRef = useRef<HTMLElement>(null)
  // The route on screen; StrictMode's second effect run sees it unchanged, so the first render moves nothing.
  const shown = useRef(route)
  const unverified = !user.emailVerified && user.providerData.some((p) => p.providerId === 'password')

  useEffect(() => {
    document.title = `${title} · Shareloom`
  }, [title])

  useEffect(() => startUpdateChecks(), [])

  useEffect(() => {
    if (shown.current === route) return
    shown.current = route
    const main = mainRef.current
    if (!main) return
    main.scrollTop = 0
    // In a narrow window (section 14) the page scrolls, not main.
    if (document.scrollingElement) document.scrollingElement.scrollTop = 0
    main.querySelector<HTMLElement>('.view h1')?.focus({ preventScroll: true })
  }, [route])

  return (
    <div className="shell app">
      <TopBar
        route={route}
        myLoomsCount={ready ? mine.length : undefined}
        pendingRequests={pendingTotal}
        machine={probe ? { name: probe.name, online: probe.networkId !== null } : undefined}
      >
        {unverified && <p className="topbar__note">Check your inbox for a link to verify your email.</p>}
      </TopBar>
      <main className="main" id="main" ref={mainRef}>
        <div className="view">
          <View />
        </div>
      </main>
    </div>
  )
}
