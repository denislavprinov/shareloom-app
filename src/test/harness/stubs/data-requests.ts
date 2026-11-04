import type * as Real from '../../../data/requests'
import { harnessData } from '../scenarios'

export const subscribeMyPendingRequests: typeof Real.subscribeMyPendingRequests = (_uid, cb) => {
  cb(harnessData().myRequests)
  return () => {}
}
export const subscribeOwnerPendingRequests: typeof Real.subscribeOwnerPendingRequests = (_uid, cb) => {
  cb(harnessData().ownerRequests)
  return () => {}
}
export const subscribePendingRequests: typeof Real.subscribePendingRequests = (loomId, cb) => {
  cb(harnessData().ownerRequests.filter((r) => r.loomId === loomId))
  return () => {}
}
export const subscribeMyRequest: typeof Real.subscribeMyRequest = (_loomId, _uid, cb) => {
  cb(harnessData().myRequest)
  return () => {}
}
export const canRequestAgainAt: typeof Real.canRequestAgainAt = () => null
export const sendJoinRequest: typeof Real.sendJoinRequest = async () => {}
export const withdrawJoinRequest: typeof Real.withdrawJoinRequest = async () => {}
export const approveJoinRequest: typeof Real.approveJoinRequest = async () => {}
export const declineJoinRequest: typeof Real.declineJoinRequest = async () => {}
