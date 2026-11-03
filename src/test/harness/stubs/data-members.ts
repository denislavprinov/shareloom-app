import type * as Real from '../../../data/members'
import { harnessData } from '../scenarios'

export const subscribeMembers: typeof Real.subscribeMembers = (loomId, cb) => {
  cb(harnessData().members[loomId] ?? [])
  return () => {}
}
export const removeMember: typeof Real.removeMember = async () => {}
export const leaveLoom: typeof Real.leaveLoom = async () => {}
export const updateMyMember: typeof Real.updateMyMember = async () => {}
