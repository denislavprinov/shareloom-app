import type { ComponentType } from 'react'
import { viewRoutes } from '../views/routes'
import type { RouteName } from './router'

/** Each route's title (the window title and the view's heading) and its view. */
export const ROUTES: Record<RouteName, { title: string; component: ComponentType }> = {
  discover: { title: 'Discover', component: viewRoutes.discover },
  'my-looms': { title: 'My looms', component: viewRoutes['my-looms'] },
  loom: { title: 'Loom', component: viewRoutes.loom },
  'join-check': { title: 'Join check', component: viewRoutes['join-check'] },
  create: { title: 'Create a loom', component: viewRoutes.create },
  machine: { title: 'This machine', component: viewRoutes.machine },
}
