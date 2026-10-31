import { useSyncExternalStore } from 'react'
import { getUpdaterState, subscribeUpdater, type UpdaterState } from './updater'

export const useUpdater = (): UpdaterState => useSyncExternalStore(subscribeUpdater, getUpdaterState)
