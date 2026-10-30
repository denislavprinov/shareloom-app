// `lib/firebase.ts` starts the RTDB offline; whatever needs it holds a retain while it runs or stays
// subscribed, so an idle app keeps no connection open (Spark allows 100).
import { goOffline, goOnline, type Database } from 'firebase/database'
import { dataContext, type DataContext } from './context'

const holders = new WeakMap<Database, number>()

/** Online from the first retain to the last release. Each release counts once, however often it is called. */
export function retainRealtime(ctx: DataContext = dataContext()): () => void {
  const { rtdb } = ctx
  const held = holders.get(rtdb) ?? 0
  holders.set(rtdb, held + 1)
  if (held === 0) goOnline(rtdb)

  let released = false
  return () => {
    if (released) return
    released = true
    const left = (holders.get(rtdb) ?? 1) - 1
    if (left > 0) {
      holders.set(rtdb, left)
    } else {
      holders.delete(rtdb)
      goOffline(rtdb)
    }
  }
}
