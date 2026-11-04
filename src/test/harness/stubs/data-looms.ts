import type * as Real from '../../../data/looms'
import { members as fixtureMembers } from '../../../views/common/fixtures'
import { harnessData, loomById } from '../scenarios'

// A scenario may list a membership with no members (Discover's card): that doc names no machine, so nothing acts on it.
export const givenTotalGB: typeof Real.givenTotalGB = (loom) => (loom.givenTotalTenths ?? 0) / 10
export const subscribeMyLooms: typeof Real.subscribeMyLooms = (uid, cb) => {
  const { mine, members } = harnessData()
  cb(mine.map(({ loom, role }) => ({
    loom, role, member: members[loom.id]?.find((m) => m.uid === uid) ?? { ...fixtureMembers[1], uid, role, machineId: '' },
  })))
  return () => {}
}
export const subscribePublicLooms: typeof Real.subscribePublicLooms = (cb) => {
  cb(harnessData().publicLooms)
  return () => {}
}
export const subscribeLoom: typeof Real.subscribeLoom = (id, cb) => {
  cb(loomById(id))
  return () => {}
}
export const getLoom: typeof Real.getLoom = async (id) => loomById(id)
export const createLoom: typeof Real.createLoom = async () => harnessData().createdId
export const updateLoom: typeof Real.updateLoom = async () => {}
export const transferOwnership: typeof Real.transferOwnership = async () => {}
export const closeLoom: typeof Real.closeLoom = async () => {}
export const stampGiven: typeof Real.stampGiven = async () => {}
