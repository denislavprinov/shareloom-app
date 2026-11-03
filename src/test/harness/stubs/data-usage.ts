import type * as Real from '../../../data/usage'
import { harnessData } from '../scenarios'

export const usageDay: typeof Real.usageDay = (d) => d.toISOString().slice(0, 10)
export const subscribeUsageForDay: typeof Real.subscribeUsageForDay = (loomId, _day, cb) => {
  cb(harnessData().usage[loomId] ?? [])
  return () => {}
}
export const writeUsage: typeof Real.writeUsage = async () => {}
