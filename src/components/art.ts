// The canvas's hero art, and which thread (one per catalogue model) a model draws in.
import all from '../assets/art/all.jpg'
import deck from '../assets/art/deck.jpg'
import signin from '../assets/art/signin.jpg'
import t0 from '../assets/art/t0.jpg'
import t1 from '../assets/art/t1.jpg'
import t2 from '../assets/art/t2.jpg'
import t3 from '../assets/art/t3.jpg'
import t4 from '../assets/art/t4.jpg'
import t5 from '../assets/art/t5.jpg'
import { catalogue } from '../catalogue/catalogue'

export type ArtName = 't0' | 't1' | 't2' | 't3' | 't4' | 't5' | 'all' | 'signin' | 'deck'

const ART: Record<ArtName, string> = { t0, t1, t2, t3, t4, t5, all, signin, deck }
const THREAD_ART = ['t0', 't1', 't2', 't3', 't4', 't5'] as const

export function artUrl(name: ArtName): string {
  return ART[name]
}

/** A model's thread (`.t0` … `.t5`) by its place in the catalogue; `null` for a model the catalogue doesn't have. */
export function threadOf(modelId: string): number | null {
  const i = catalogue.findIndex((m) => m.id === modelId)
  return i < 0 ? null : i % THREAD_ART.length
}

export function artFor(modelId: string): ArtName {
  const thread = threadOf(modelId)
  return thread === null ? 'all' : THREAD_ART[thread]
}
