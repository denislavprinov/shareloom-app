import type * as Real from '../../../data/acl'

export const reconcileAcl: typeof Real.reconcileAcl = async () => ({ checked: [], fixed: [], failed: [] })
export const subscribeAcl: typeof Real.subscribeAcl = () => () => {}
export const aclDrifted: typeof Real.aclDrifted = () => false
export const repairAcl: typeof Real.repairAcl = async () => 'unchanged'
