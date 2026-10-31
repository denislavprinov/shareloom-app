import type { LanBeacon } from '../ipc/commands'

// Beacons from this network only: a machine on another network can't serve a lan loom here.
// `key` is Plan 1's `loomKey(loomId)`.
export function beaconsFor(scan: LanBeacon[], key: string, networkId: string | null): LanBeacon[] {
  if (networkId === null) return []
  return scan.filter((b) => b.loomKey === key && b.networkId === networkId)
}

// Public looms announce their ID; private ones only their key, so they never show up here.
export function publicLoomIdsSeen(scan: LanBeacon[], networkId: string | null): string[] {
  if (networkId === null) return []
  const ids = new Set<string>()
  for (const b of scan) if (b.networkId === networkId && b.loomId !== null) ids.add(b.loomId)
  return [...ids]
}
