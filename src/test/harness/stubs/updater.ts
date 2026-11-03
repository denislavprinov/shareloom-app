import type * as Real from '../../../update/updater'
import { harnessData } from '../scenarios'

export const getUpdaterState: typeof Real.getUpdaterState = () => harnessData().updater
export const subscribeUpdater: typeof Real.subscribeUpdater = () => () => {}
export const isUpdating: typeof Real.isUpdating = () => false
export const onUpdatingChange: typeof Real.onUpdatingChange = () => () => {}
export const checkForUpdates: typeof Real.checkForUpdates = async () => {}
export const restartToUpdate: typeof Real.restartToUpdate = async () => {}
export const startUpdateChecks: typeof Real.startUpdateChecks = () => () => {}
