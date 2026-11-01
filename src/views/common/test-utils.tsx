// Helpers for the view tests.
import { render, type RenderResult } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import type { ReactElement, ReactNode } from 'react'
import { vi } from 'vitest'
import { sampleIdentity, sampleProbe, sampleSpeed } from '../../ipc/mocks'
import { apple36 } from './fixtures'
import { LoomsContext, type LoomsState } from './LoomsContext'
import { MachineContext, type MachineState } from './MachineContext'

/**
 * Replaces `window.matchMedia` with full `MediaQueryList`s: `matches` is `reduced` for
 * `(prefers-reduced-motion: reduce)` and false otherwise. src/test/setup.ts's stub returns only
 * `{ matches, media }`, so a hook that subscribes to the query would throw.
 */
export function stubMatchMedia(reduced: boolean): void {
  const matchMedia = (query: string): MediaQueryList => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reduced : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })
  Object.assign(window, { matchMedia })
}

/**
 * Renders `ui` inside MachineContext and LoomsContext (kept on `rerender`). Defaults: this machine is `apple36`,
 * probed and speed-tested, with no looms or requests, `ready` and `configsReady`. `o.machine` and `o.looms` override
 * single fields; unless given, `roleIn` and `pendingTotal` follow the `mine` and `requestsByLoom` passed. `o.hash`
 * becomes `location.hash` before the render. `user` also drives fake timers when a test turns them on.
 */
// oxlint-disable-next-line react/only-export-components
export function renderView(
  ui: ReactElement, o: { machine?: Partial<MachineState>; looms?: Partial<LoomsState>; hash?: string } = {},
): RenderResult & { user: UserEvent } {
  if (o.hash !== undefined) history.replaceState(null, '', o.hash.startsWith('#') ? o.hash : `#${o.hash}`)
  const machine: MachineState = {
    identity: sampleIdentity, probe: sampleProbe, speed: apple36.speed, snapshot: apple36,
    probeError: null, speedTesting: false, speedError: null,
    reprobe: vi.fn(async () => sampleProbe), runSpeedTest: vi.fn(async () => sampleSpeed),
    ...o.machine,
  }
  const mine = o.looms?.mine ?? []
  const requestsByLoom = o.looms?.requestsByLoom ?? {}
  const looms: LoomsState = {
    ready: true, configsReady: true, mine, pending: [], requestsByLoom,
    pendingTotal: Object.values(requestsByLoom).reduce((n, list) => n + list.length, 0),
    runtimeStatus: null, progress: {}, diskUsage: [],
    roleIn: (loomId) => mine.find((m) => m.loom.id === loomId)?.role ?? null,
    refreshDisk: vi.fn(), deleteModel: vi.fn(async () => {}),
    ...o.looms,
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MachineContext value={machine}>
      <LoomsContext value={looms}>{children}</LoomsContext>
    </MachineContext>
  )
  const user = userEvent.setup({
    advanceTimers: (ms) => {
      if (vi.isFakeTimers()) vi.advanceTimersByTime(ms)
    },
  })
  const result: RenderResult = render(ui, { wrapper })
  return { ...result, user }
}
