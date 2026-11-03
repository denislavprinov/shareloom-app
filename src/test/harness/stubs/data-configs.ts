import type * as Real from '../../../data/configs'
import { harnessData } from '../scenarios'

export const subscribeConfigs: typeof Real.subscribeConfigs = (_uid, _machineId, cb) => {
  cb(harnessData().configs)
  return () => {}
}
export const saveConfig: typeof Real.saveConfig = async () => {}
