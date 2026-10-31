import { Icon, type IconName } from '../components/Icon'
import { Logo } from '../components/Logo'
import { UpdateChip } from '../update/UpdateChip'
import { AccountMenu } from './AccountMenu'
import { NAV_PARENT, type Route, type RouteName } from './router'

interface SidebarProps {
  route: Route
  myLoomsCount?: number
  pendingRequests?: number
  machine?: { name: string; online: boolean }
}

/** The nav in the design source's order. */
const NAV: [RouteName, string, IconName][] = [
  ['discover', 'Discover', 'discover'],
  ['my-looms', 'My looms', 'looms'],
  ['create', 'Create loom', 'create'],
  ['machine', 'This machine', 'machine'],
]

/** `page` on the route's own item, `true` on the item it sits under. */
function currentOf(route: Route, item: RouteName): 'page' | 'true' | undefined {
  if (route.name === item) return 'page'
  if (NAV_PARENT[route.name] === item) return 'true'
  return undefined
}

export function Sidebar({ route, myLoomsCount, pendingRequests, machine }: SidebarProps) {
  return (
    <nav className="sidebar" aria-label="Main">
      <Logo />
      <ul className="nav">
        {NAV.map(([name, label, icon]) => (
          <li key={name}>
            <a href={`#${name}`} aria-current={currentOf(route, name)}>
              <Icon name={icon} />
              <span>{label}</span>
              {name === 'my-looms' && myLoomsCount !== undefined && <span className="nav__count">{myLoomsCount}</span>}
              {name === 'my-looms' && !!pendingRequests && (
                <span className="badge nav__badge" aria-label={`${pendingRequests} join requests waiting`}>
                  {pendingRequests}
                </span>
              )}
            </a>
          </li>
        ))}
      </ul>
      <div className="sidebar__foot">
        <UpdateChip />
        <AccountMenu />
        {machine && (
          <a className="machine-line" href="#machine">
            <span className={machine.online ? 'online' : 'online is-offline'} aria-hidden="true" />
            {machine.name} · {machine.online ? 'Online' : 'Offline'}
          </a>
        )}
      </div>
    </nav>
  )
}
