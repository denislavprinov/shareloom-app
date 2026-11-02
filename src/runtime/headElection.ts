// The head election of a split loom (lan, or split internet), decided from presence and `/head/{loomId}`: the online
// member giving the most memory claims first (ties: the lowest machineId), the others wait 3 s; a holder that stops
// being a candidate releases, and a split internet holder that can't hold the model hands over once per term to one
// that gives more (`HeadMemory` is what keeps that from thrashing). Copies looms have no head.
import { gte } from '../checks/memory'
import { isSplit } from '../data/layout'
import type { Head, LoomDoc, Presence, RuntimeStatus } from '../data/types'

export type HeadAction =
  | { kind: 'none' } | { kind: 'claim' } | { kind: 'claim-after'; ms: 3000 | 15000 } | { kind: 'release' } | { kind: 'hand-over' }

type MyState = RuntimeStatus['looms'][number]['state']

const CANDIDATE_STATES: ReadonlySet<MyState> = new Set(['serving', 'loading', 'idle'])

const isCandidate = (p: Presence) => CANDIDATE_STATES.has(p.state) && p.givenMemoryGB > 0

export function decideHead(i: {
  loom: Pick<LoomDoc, 'network' | 'layout'>; machineId: string; myState: MyState | null; myGivenGB: number
  head: Head | null; presence: Record<string, Presence>
  modelMemoryGB: number | null; myLoad: number
  handedOver: boolean; raisedPast: boolean; formerBack: boolean; failedHeads: ReadonlyMap<string, number>
}): HeadAction {
  if (!isSplit(i.loom)) return { kind: 'none' }
  // The rules refuse a claim before my own presence is written, so it must be in the snapshot, not just sent.
  const iAmCandidate = i.myState !== null && CANDIDATE_STATES.has(i.myState) && i.myGivenGB > 0
    && i.presence[i.machineId] !== undefined
  const iAmHead = i.head?.machineId === i.machineId
  const others = Object.entries(i.presence).filter(([machineId, p]) => machineId !== i.machineId && isCandidate(p))
  if (iAmHead && !iAmCandidate) return { kind: 'release' }
  // Givens strictly grow along a chain of these, so it ends.
  if (iAmHead && i.loom.network === 'internet' && !i.handedOver && i.modelMemoryGB !== null && !gte(i.myGivenGB, i.modelMemoryGB)) {
    const beforeServing = i.myState !== 'serving'
      && others.some(([machineId, p]) => !i.failedHeads.has(machineId) && p.givenMemoryGB > i.myGivenGB)
    const whileIdle = i.myState === 'serving' && i.myLoad === 0 && (i.raisedPast || i.formerBack)
    if (beforeServing || whileIdle) return { kind: 'hand-over' }
  }
  if (i.head !== null && i.presence[i.head.machineId] !== undefined) return { kind: 'none' }
  if (!iAmCandidate) return { kind: 'none' }

  const beatsMe = others.some(([machineId, p]) =>
    p.givenMemoryGB > i.myGivenGB || (p.givenMemoryGB === i.myGivenGB && machineId < i.machineId))
  if (!beatsMe) return { kind: 'claim' }
  return { kind: 'claim-after', ms: i.handedOver ? 15000 : 3000 }
}

const FORMER_BACK_MS = 120_000

/** What this machine remembers of a loom's head between snapshots: `decideHead` reads one snapshot and this. */
export interface HeadMemory {
  below: ReadonlySet<string>            // other members, last seen giving less than the model
  raised: boolean                       // one of them has since covered it, and someone still does
  former: string | null                 // the last other machine to hold the head
  formerHolds: boolean                  // it holds it now; `formerGiven` and `formerServed` are for this term
  formerSince: number                   // when it claimed, in the server's time, as `Presence.lastSeen` is
  formerGiven: number
  formerServed: boolean                 // it published `serving` after that claim
  backSince: number | null              // since when it, no longer holding, covers the model alone
  handedOver: boolean                   // this machine released once in this term
  failed: ReadonlyMap<string, number>   // machines whose term never published `serving`, with the given they had then
}

export const NEW_HEAD_MEMORY: HeadMemory = {
  below: new Set(), raised: false, former: null, formerHolds: false, formerSince: 0, formerGiven: 0, formerServed: false,
  backSince: null, handedOver: false, failed: new Map(),
}

export function observeHead(
  mem: HeadMemory,
  i: { machineId: string; head: Head | null; presence: Record<string, Presence>; modelMemoryGB: number | null; myGivenGB: number },
  now: number,
): HeadMemory {
  const model = i.modelMemoryGB
  const holding = i.head !== null && i.head.machineId !== i.machineId ? i.head : null
  const holder = holding?.machineId ?? null
  const seen = holder === null ? undefined : i.presence[holder]
  const sameTerm = mem.formerHolds && mem.former === holder
  const formerSince = holding?.since ?? mem.formerSince
  // A worker that claims still shows its worker `serving` until its next write, up to a minute on (`presence.ts`), so
  // only one published after the claim counts. A missed read only skips a hand-over.
  const served = (p: Presence) => p.state === 'serving' && p.lastSeen >= formerSince
  const formerServed = (sameTerm && mem.formerServed) || (seen !== undefined && served(seen))

  const failed = new Map(mem.failed)
  if (mem.former !== null && mem.formerHolds && !sameTerm && !mem.formerServed) failed.set(mem.former, mem.formerGiven)
  for (const [machineId, given] of failed) {
    const p = i.presence[machineId]
    if (p !== undefined && (served(p) || p.givenMemoryGB !== given)) failed.delete(machineId)
  }

  const covers = (machineId: string) => {
    const p = i.presence[machineId]
    return model !== null && p !== undefined && isCandidate(p) && !failed.has(machineId) && gte(p.givenMemoryGB, model)
  }
  const others = Object.keys(i.presence).filter((machineId) => machineId !== i.machineId)
  const former = holder ?? mem.former
  // Neither counts while another machine holds the head, or while this one holds the model itself.
  const mayMove = holder === null && model !== null && !gte(i.myGivenGB, model)
  return {
    below: new Set(model === null ? [] : others.filter((machineId) => !gte(i.presence[machineId].givenMemoryGB, model))),
    raised: mayMove && (mem.raised || [...mem.below].some(covers)) && others.some(covers),
    former,
    formerHolds: holder !== null,
    formerSince,
    formerGiven: seen?.givenMemoryGB ?? (sameTerm ? mem.formerGiven : 0),
    formerServed,
    backSince: mayMove && former !== null && covers(former) ? mem.backSince ?? now : null,
    // A holder that hasn't served doesn't start a new term here: with a member that never claims, two smaller ones
    // would otherwise hand over to each other for ever.
    handedOver: mem.handedOver && !(holder !== null && formerServed),
    failed,
  }
}

export function formerIsBack(mem: HeadMemory, now: number): boolean {
  return mem.backSince !== null && now - mem.backSince >= FORMER_BACK_MS
}
