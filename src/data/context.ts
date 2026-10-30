// The Firebase handles every data function uses. `lib/firebase.ts` registers the app's; the emulator
// tests pass their own per call (`ctx` on writes, `opts.ctx` on subscriptions) to act as several users.
import type { Database } from 'firebase/database'
import type { Firestore } from 'firebase/firestore'

export interface DataContext { db: Firestore; rtdb: Database }

export interface SubOpts { ctx?: DataContext; onError?: (e: Error) => void }   // onError defaults to console.warn

export type Unsubscribe = () => void

let current: DataContext | null = null

export function setDataContext(ctx: DataContext): void {
  current = ctx
}

export function dataContext(): DataContext {
  if (!current) throw new Error('Firebase is not initialised: import src/lib/firebase.ts first')
  return current
}
