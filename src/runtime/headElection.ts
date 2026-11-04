// The head election of a split loom (lan, or split internet), decided from presence and `/head/{loomId}`: the online
// member giving the most memory (the approved amount; a member from before amounts: what presence says) claims first
// (ties: the lowest machineId), the others wait 3 s; a holder that stops being a candidate releases. Copies looms have
// no head.
import { isSplit } from '../data/layout'
import type { Head, LoomDoc, Presence, RuntimeStatus } from '../data/types'

export type HeadAction = { kind: 'none' } | { kind: 'claim' } | { kind: 'claim-after'; ms: 3000 } | { kind: 'release' }

type MyState = RuntimeStatus['looms'][number]['state']

const CANDIDATE_STATES: ReadonlySet<MyState> = new Set(['serving', 'loading', 'idle'])

export function decideHead(i: {
  loom: Pick<LoomDoc, 'network' | 'layout'>; machineId: string; myState: MyState | null; myGivenGB: number
  head: Head | null; presence: Record<string, Presence>; givens: Record<string, number | null>
}): HeadAction {
  if (!isSplit(i.loom)) return { kind: 'none' }
  // The rules refuse a claim before my own presence is written, so it must be in the snapshot, not just sent.
  const iAmCandidate = i.myState !== null && CANDIDATE_STATES.has(i.myState) && i.myGivenGB > 0
    && i.presence[i.machineId] !== undefined
  const iAmHead = i.head?.machineId === i.machineId
  if (iAmHead && !iAmCandidate) return { kind: 'release' }
  if (i.head !== null && i.presence[i.head.machineId] !== undefined) return { kind: 'none' }
  if (!iAmCandidate) return { kind: 'none' }

  const others = Object.entries(i.presence)
    .map(([machineId, p]) => ({ machineId, state: p.state, givenGB: i.givens[machineId] ?? p.givenMemoryGB }))
    .filter((o) => o.machineId !== i.machineId && CANDIDATE_STATES.has(o.state) && o.givenGB > 0)
  const beatsMe = others.some((o) => o.givenGB > i.myGivenGB || (o.givenGB === i.myGivenGB && o.machineId < i.machineId))
  return beatsMe ? { kind: 'claim-after', ms: 3000 } : { kind: 'claim' }
}
