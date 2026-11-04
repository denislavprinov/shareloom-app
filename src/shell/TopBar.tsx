import { useEffect, useState, type ReactNode } from 'react'
import { Logo } from '../components/Logo'
import { UpdateChip } from '../update/UpdateChip'
import { AccountMenu } from './AccountMenu'
import { NAV_PARENT, type Route, type RouteName } from './router'

interface TopBarProps {
  route: Route
  myLoomsCount?: number
  pendingRequests?: number
  machine?: { name: string; online: boolean }
  /** A row under the bar, part of what stays on screen. */
  children?: ReactNode
}

/** The nav in the design source's order. */
const NAV: [RouteName, string][] = [
  ['discover', 'Discover'],
  ['my-looms', 'My looms'],
  ['create', 'Create loom'],
  ['machine', 'This machine'],
]

/** `page` on the route's own item, `true` on the item it sits under. */
function currentOf(route: Route, item: RouteName): 'page' | 'true' | undefined {
  if (route.name === item) return 'page'
  if (NAV_PARENT[route.name] === item) return 'true'
  return undefined
}

/** `.main` scrolls above 800 px and the page below. A rubber-band past the top reads negative: that isn't scrolled. */
function scrolled(): boolean {
  return ((document.getElementById('main')?.scrollTop || document.scrollingElement?.scrollTop) ?? 0) > 0
}

/**
 * The bar, in the shell and not in each hero (spec section 10): `.hero`'s `overflow: hidden` would cut the account
 * menu, and scrolling would lose the nav.
 */
export function TopBar({ route, myLoomsCount, pendingRequests, machine, children }: TopBarProps) {
  const [solid, setSolid] = useState(false)

  useEffect(() => {
    const onScroll = () => setSolid(scrolled())
    // Capture, because `scroll` doesn't bubble.
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => window.removeEventListener('scroll', onScroll, { capture: true })
  }, [])

  const machineLine = machine && `${machine.name} · ${machine.online ? 'Online' : 'Offline'}`

  return (
    <header className={solid ? 'topbar topbar--solid' : 'topbar'}>
      <div className="bar">
        <a className="brand" href="#discover" aria-label="Shareloom">
          <Logo />
        </a>
        <nav className="nav" aria-label="Main">
          {NAV.map(([name, label]) => (
            <a key={name} href={`#${name}`} aria-current={currentOf(route, name)}>
              {label}
              {name === 'my-looms' && myLoomsCount !== undefined && <span className="nav__n">{myLoomsCount}</span>}
              {name === 'my-looms' && !!pendingRequests && (
                <span className="badge" aria-label={`${pendingRequests} join requests waiting`}>
                  {pendingRequests}
                </span>
              )}
            </a>
          ))}
        </nav>
        <div className="bar__end">
          <UpdateChip />
          {machine && (
            // The label, because the words go in a narrow window and leave only the dot.
            <a className="mline" href="#machine" aria-label={machineLine}>
              <span className={machine.online ? 'online' : 'online online--off'} aria-hidden="true" />
              <span className="mline__t">{machineLine}</span>
            </a>
          )}
          <AccountMenu />
        </div>
      </div>
      {children}
    </header>
  )
}
