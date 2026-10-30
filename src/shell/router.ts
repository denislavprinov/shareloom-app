// The hash router: `#name/arg1/arg2?k=v`, as in the design source.
import { useEffect, useState } from 'react'

export type RouteName = 'discover' | 'my-looms' | 'loom' | 'join-check' | 'create' | 'machine'
export type Route = { name: RouteName; args: string[]; query: URLSearchParams }

const NAMES: readonly string[] = ['discover', 'my-looms', 'loom', 'join-check', 'create', 'machine'] satisfies RouteName[]

/** The nav item a route sits under: it gets `aria-current="true"` there. */
export const NAV_PARENT: Partial<Record<RouteName, RouteName>> = { loom: 'my-looms', 'join-check': 'discover' }

/** A malformed escape (`%E0`) is kept as typed rather than throwing. */
function decode(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

/** Parses `location.hash`; an unknown name gives `discover`. */
export function parseHash(hash: string): Route {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  const q = raw.indexOf('?')
  const query = new URLSearchParams(q === -1 ? '' : raw.slice(q + 1))
  const [name, ...args] = (q === -1 ? raw : raw.slice(0, q)).split('/')
  if (!NAMES.includes(name)) return { name: 'discover', args: [], query }
  return { name: name as RouteName, args: args.filter(Boolean).map(decode), query }
}

/** The current route; re-renders on every `hashchange`. */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(location.hash))
  useEffect(() => {
    const onChange = () => setRoute(parseHash(location.hash))
    addEventListener('hashchange', onChange)
    return () => removeEventListener('hashchange', onChange)
  }, [])
  return route
}

/** Navigates to `hash`. When it is already the current hash, re-renders it, as the browser wouldn't. */
export function go(hash: string): void {
  const target = hash.startsWith('#') ? hash : `#${hash}`
  if (location.hash === target) dispatchEvent(new HashChangeEvent('hashchange', { oldURL: location.href, newURL: location.href }))
  else location.hash = target
}
