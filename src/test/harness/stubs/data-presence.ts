import type * as Real from '../../../data/presence'
import { harnessData } from '../scenarios'

export const subscribePresence: typeof Real.subscribePresence = (loomId, cb) => {
  cb(harnessData().presence[loomId] ?? {})
  return () => {}
}
export const subscribeHead: typeof Real.subscribeHead = (loomId, cb) => {
  cb(harnessData().heads[loomId] ?? null)
  return () => {}
}
export const createPresenceWriter: typeof Real.createPresenceWriter = () => ({ write: () => {}, stop: async () => {} })
export const claimHead: typeof Real.claimHead = async () => false
export const releaseHead: typeof Real.releaseHead = async () => {}
