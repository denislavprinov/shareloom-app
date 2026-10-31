// This machine: its identity, the probe, the last speed test and the snapshot the checks and requests use.
// It keeps users/{uid}/machines/{machineId} up to date.
import { getVersion } from '@tauri-apps/api/app'
import { Timestamp } from 'firebase/firestore'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { getMachine, saveMachine } from '../../data/machines'
import type { MachineSnapshot } from '../../data/types'
import {
  machineIdentity, machineProbe, speedTest, toIpcError, type MachineIdentity, type ProbeResult, type SpeedResult,
} from '../../ipc/commands'

export interface MachineState {
  identity: { machineId: string; nodeId: string } | null
  probe: ProbeResult | null
  speed: MachineSnapshot['speed']            // last persisted test, or null
  snapshot: MachineSnapshot | null           // probe + speed + appVersion; null until probed
  probeError: string | null
  speedTesting: boolean; speedError: string | null
  reprobe(): Promise<ProbeResult | null>
  runSpeedTest(): Promise<SpeedResult | null>
}

// oxlint-disable-next-line react/only-export-components
export const MachineContext = createContext<MachineState | null>(null)

const SPEED_ERROR = 'Couldn’t reach the Shareloom server.'
const FOCUS_GAP_MS = 60_000
const REPROBE_MS = 5 * 60_000

/** What the async work reads and writes, one per mount: a result that lands after its mount ended is dropped. */
interface Live {
  identity: MachineIdentity | null
  probe: ProbeResult | null
  speed: MachineSnapshot['speed']
  appVersion: string | null
  speedKnown: boolean                        // getMachine answered or a test ran, so saving `speed` loses nothing
  storedFailed: boolean                      // getMachine failed: the next reprobe asks again
  saved: string | null                       // the last doc saved, as JSON
  probedAt: number
}

const warn = (what: string) => (e: unknown) => console.warn(`${what} failed`, e)
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Keyed by uid: a new user starts from nothing, with its own timers. */
export function MachineProvider({ uid, children }: { uid: string; children: ReactNode }) {
  return <Machine key={uid} uid={uid}>{children}</Machine>
}

function Machine({ uid, children }: { uid: string; children: ReactNode }) {
  const [identity, setIdentity] = useState<MachineIdentity | null>(null)
  const [probe, setProbe] = useState<ProbeResult | null>(null)
  const [speed, setSpeed] = useState<MachineSnapshot['speed']>(null)
  const [appVersion, setAppVersion] = useState<string | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [speedTesting, setSpeedTesting] = useState(false)
  const [speedError, setSpeedError] = useState<string | null>(null)
  const live = useRef<Live | null>(null)
  // Refs outlive StrictMode's second effect run: one save queue and one speed test per provider.
  const saving = useRef<Promise<void>>(Promise.resolve())
  const speedRun = useRef<Promise<SpeedResult | null> | null>(null)

  /**
   * Queues a save of the machine doc. Skipped until identity, probe, app version and the stored speed are known,
   * and when nothing changed since the last save that went through: a rejected one (offline) is retried next time.
   */
  const save = useCallback((l: Live) => {
    saving.current = saving.current.then(async () => {
      if (live.current !== l || !l.identity || !l.probe || l.appVersion === null || !l.speedKnown) return
      const doc = { ...l.probe, speed: l.speed, appVersion: l.appVersion, nodeId: l.identity.nodeId }
      const json = JSON.stringify(doc)
      if (json === l.saved) return
      try {
        await saveMachine(uid, l.identity.machineId, doc)
        l.saved = json
      } catch (e) {
        warn('Saving the machine doc')(e)
      }
    })
  }, [uid])

  /** One run at a time: a call while a test runs gets the same promise. Resolves null when the relay can't be reached. */
  const runSpeedTest = useCallback((): Promise<SpeedResult | null> => {
    if (speedRun.current) return speedRun.current
    setSpeedTesting(true)
    setSpeedError(null)
    const run = speedTest().then(
      (result) => {
        const l = live.current
        if (l) {
          l.speed = { ...result, at: Timestamp.now() }
          l.speedKnown = true
          setSpeed(l.speed)
          save(l)
        }
        return result
      },
      (e: unknown) => {
        warn('The speed test')(e)
        setSpeedError(SPEED_ERROR)
        return null
      },
    ).finally(() => {
      speedRun.current = null
      setSpeedTesting(false)
    })
    speedRun.current = run
    return run
  }, [save])

  /** Reads the stored speed; with none stored (and none tested yet) it starts the one background test. */
  const loadStored = useCallback(async (l: Live) => {
    if (!l.identity) return
    try {
      const stored = await getMachine(uid, l.identity.machineId)
      if (live.current !== l) return
      l.speedKnown = true
      if (l.speed === null && stored?.speed) {
        l.speed = stored.speed
        setSpeed(stored.speed)
      }
    } catch (e) {
      l.storedFailed = true
      warn('Loading the machine doc')(e)
      return
    }
    save(l)
    if (l.speed === null) void runSpeedTest()
  }, [uid, save, runSpeedTest])

  const reprobe = useCallback(async (): Promise<ProbeResult | null> => {
    const l = live.current
    if (!l) return null
    l.probedAt = Date.now()
    if (l.storedFailed) {
      l.storedFailed = false
      void loadStored(l)
    }
    let result: ProbeResult
    try {
      result = await machineProbe()
    } catch (e) {
      if (live.current === l) setProbeError(toIpcError(e).message)
      return null
    }
    if (live.current !== l) return result
    // An unchanged probe keeps its object, so the snapshot (and what reads it) stays put.
    if (!sameJson(l.probe, result)) {
      l.probe = result
      setProbe(result)
    }
    setProbeError(null)
    save(l)
    return result
  }, [loadStored, save])

  useEffect(() => {
    const l: Live = {
      identity: null, probe: null, speed: null, appVersion: null, speedKnown: false, storedFailed: false, saved: null, probedAt: 0,
    }
    live.current = l
    getVersion().then((v) => {
      if (live.current !== l) return
      l.appVersion = v
      setAppVersion(v)
      save(l)
    }, warn('Reading the app version'))
    machineIdentity().then((id) => {
      if (live.current !== l) return
      l.identity = id
      setIdentity(id)
      return loadStored(l)
    }, warn('Loading the machine identity'))
    void reprobe()

    const onFocus = () => {
      if (Date.now() - l.probedAt >= FOCUS_GAP_MS) void reprobe()
    }
    window.addEventListener('focus', onFocus)
    const timer = setInterval(() => void reprobe(), REPROBE_MS)
    return () => {
      live.current = null
      window.removeEventListener('focus', onFocus)
      clearInterval(timer)
    }
  }, [save, loadStored, reprobe])

  const snapshot = useMemo<MachineSnapshot | null>(
    () => (probe && appVersion !== null ? { ...probe, speed, appVersion } : null),
    [probe, speed, appVersion],
  )
  const value = useMemo<MachineState>(
    () => ({ identity, probe, speed, snapshot, probeError, speedTesting, speedError, reprobe, runSpeedTest }),
    [identity, probe, speed, snapshot, probeError, speedTesting, speedError, reprobe, runSpeedTest],
  )
  return <MachineContext value={value}>{children}</MachineContext>
}

// oxlint-disable-next-line react/only-export-components
export function useMachine(): MachineState {
  const machine = useContext(MachineContext)
  if (!machine) throw new Error('useMachine must be used inside MachineProvider')
  return machine
}
