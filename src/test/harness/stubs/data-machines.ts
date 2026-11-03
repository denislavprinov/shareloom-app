import type * as Real from '../../../data/machines'
import { harnessData } from '../scenarios'

export const getMachine: typeof Real.getMachine = async () => harnessData().storedMachine
export const saveMachine: typeof Real.saveMachine = async () => {}
