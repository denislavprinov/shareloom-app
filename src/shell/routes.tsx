import type { ComponentType } from 'react'
import { Create } from '../views/create/Create'
import { Discover } from '../views/discover/Discover'
import { JoinCheck } from '../views/join-check/JoinCheck'
import { LoomView } from '../views/loom/LoomView'
import { MachineView } from '../views/machine/MachineView'
import { MyLooms } from '../views/my-looms/MyLooms'
import type { RouteName } from './router'

/** Each route's title (the window title and the view's heading) and its view. */
export const ROUTES: Record<RouteName, { title: string; component: ComponentType }> = {
  discover: { title: 'Discover', component: Discover },
  'my-looms': { title: 'My looms', component: MyLooms },
  loom: { title: 'Loom', component: LoomView },
  'join-check': { title: 'Join check', component: JoinCheck },
  create: { title: 'Create a loom', component: Create },
  machine: { title: 'This machine', component: MachineView },
}
