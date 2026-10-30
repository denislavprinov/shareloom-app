import type { User } from 'firebase/auth'
import { useEffect, useRef } from 'react'
import { useRoute } from './router'
import { ROUTES } from './routes'
import { SessionProvider, useSession } from './session'
import { Sidebar } from './Sidebar'

/** Signed in: the session, then the window shell. */
export function SignedInShell({ user }: { user: User }) {
  return (
    <SessionProvider user={user}>
      <Shell />
    </SessionProvider>
  )
}

function Shell() {
  const { user } = useSession()
  const route = useRoute()
  const { title, component: View } = ROUTES[route.name]
  const mainRef = useRef<HTMLElement>(null)
  // The route on screen; StrictMode's second effect run sees it unchanged, so the first render moves nothing.
  const shown = useRef(route)
  const unverified = !user.emailVerified && user.providerData.some((p) => p.providerId === 'password')

  useEffect(() => {
    document.title = `${title} · Shareloom`
  }, [title])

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
    <div className="shell">
      <Sidebar route={route} />
      <main className="main" id="main" ref={mainRef}>
        <div className="view">
          {unverified && <p className="eyebrow">Check your inbox for a link to verify your email.</p>}
          <View />
        </div>
      </main>
    </div>
  )
}
