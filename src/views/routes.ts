// The view for each route, and the hashes that lead to them. Every view is a hoisted `export function`: the views
// import `href` from here, so this module and theirs import each other.
import type { ComponentType } from 'react'
import type { RouteName } from '../shell/router'
import { Create } from './create/Create'
import { Discover } from './discover/Discover'
import { JoinCheck } from './join-check/JoinCheck'
import { LoomView } from './loom/LoomView'
import { MachineView } from './machine/MachineView'
import { MyLooms } from './my-looms/MyLooms'

export type LoomTab = 'overview' | 'use' | 'requests' | 'settings'

export const viewRoutes: Record<RouteName, ComponentType> = {
  discover: Discover,
  'my-looms': MyLooms,
  loom: LoomView,
  'join-check': JoinCheck,
  create: Create,
  machine: MachineView,
}

export const href = {
  discover: (q?: { qualify?: boolean }): string => (q?.qualify ? '#discover?qualify=1' : '#discover'),
  myLooms: (): string => '#my-looms',
  loom: (id: string, tab?: LoomTab): string => `#loom/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`,
  joinCheck: (id: string): string => `#join-check/${encodeURIComponent(id)}`,
  create: (): string => '#create',
  machine: (): string => '#machine',
}
