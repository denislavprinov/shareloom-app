// One run of the join check: a fresh probe, this run's speed test (internet) or LAN scan (lan) and the model file on
// disk, evaluated against the loom. Rows reveal in order: each turns `testing` when the one before is done, and `done`
// once its input settled and its minimum time passed.
import { Timestamp } from 'firebase/firestore'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { evaluateChecks, type CheckRow, type Evaluation } from '../../checks/evaluate'
import { beaconsFor } from '../../checks/lan'
import { loomKey } from '../../checks/loomId'
import type { CheckId, Loom, MachineSnapshot } from '../../data/types'
import { lanScan, modelDiskUsage, type ProbeResult } from '../../ipc/commands'
import { useMachine } from '../common/MachineContext'

export type RowPhase = 'waiting' | 'testing' | 'done'

/** The least time each row shows "Testing…"; none under reduced motion. */
export const ROW_MIN_MS: Record<CheckId, number> = {
  cpu: 600, gpu: 700, ram: 450, os: 300, disk: 300, 'whole-model': 350, 'same-network': 400, down: 1300, up: 1100, latency: 500,
}

export interface CheckRun {
  evaluation: Evaluation | null      // null until every input settled
  machine: MachineSnapshot | null    // the exact snapshot evaluated (fresh probe + this run's speed + appVersion); the request sends this
  phases: Record<CheckId, RowPhase>  // drives the row animation
  running: boolean
  rerun(): void
  rows: CheckRow[]                   // the loom's rows: labels and minimums from the start, values once their input settled
}

/** What this run resolved; a key is absent until its input settles. */
interface Inputs {
  probe?: ProbeResult | null         // null: no probe now and none before
  speed?: MachineSnapshot['speed']   // internet; null: the test failed
  sameNetwork?: boolean | null       // lan; null: the scan failed
  onDiskGB?: number
}

const ROW_INPUTS: Record<CheckId, (keyof Inputs)[]> = {
  'same-network': ['sameNetwork'], cpu: ['probe'], gpu: ['probe'], ram: ['probe'], 'whole-model': ['probe'], os: ['probe'],
  disk: ['probe', 'onDiskGB'], down: ['speed'], up: ['speed'], latency: ['speed'],
}

interface Run {
  key: number
  minMs: Record<CheckId, number>
  startedAt: number
  inputs: Inputs
  settledAt: Partial<Record<keyof Inputs, number>>
  clock: number                      // the time the phases are shown for: the last input settled or row timer fired
}

const CHECK_IDS = Object.keys(ROW_MIN_MS) as CheckId[]
const each = <T>(v: T) => Object.fromEntries(CHECK_IDS.map((id) => [id, v])) as Record<CheckId, T>
const ALL_WAITING = each<RowPhase>('waiting')
const NO_DELAY = each(0)
const IDLE = { phases: ALL_WAITING, next: null }
const GIB = 2 ** 30                  // the probe's GB (freeDiskGB) are GiB
const SCAN_MS = 3000

/** Stands in for the machine until the probe settles: rows not done show only their label and minimum. */
const NO_MACHINE: Omit<MachineSnapshot, 'appVersion'> = {
  machineId: '', name: '', os: 'linux', osVersion: '', cpuModel: '', cpuCores: 0, gpuModel: null, vramGB: null,
  unifiedMemory: false, ramGB: 0, usableModelMemoryGB: 0, freeDiskGB: 0, networkId: null, networkName: null, speed: null,
}

const settled = (inputs: Inputs, keys: (keyof Inputs)[]) => keys.every((k) => inputs[k] !== undefined)

/**
 * The phases at `run.clock`, and when they next change (null: not before another input settles). A row starts when
 * the one before is done and is done at the later of its start + minimum time and the moment its input settled.
 */
function phasesAt(run: Run, order: CheckId[]): { phases: Record<CheckId, RowPhase>; next: number | null } {
  const phases = { ...ALL_WAITING }
  let start = run.startedAt
  for (const id of order) {
    phases[id] = 'testing'
    const inputsAt = ROW_INPUTS[id].map((k) => run.settledAt[k])
    if (inputsAt.some((t) => t === undefined)) return { phases, next: null }
    const done = Math.max(start + run.minMs[id], ...(inputsAt as number[]))
    if (done > run.clock) return { phases, next: done }
    phases[id] = 'done'
    start = done
  }
  return { phases, next: null }
}

export function useCheckRun({ loom, model }: { loom: Loom; model: CatalogueModel }): CheckRun {
  const ctx = useMachine()
  // The run's async work reads the context through this, so a value it reads after an await is the current one.
  const latest = useRef(ctx)
  useEffect(() => {
    latest.current = ctx
  })
  const runs = useRef(0)
  const [round, setRound] = useState(0)
  const [run, setRun] = useState<Run | null>(null)
  const internet = loom.network === 'internet'
  const loomId = loom.id
  const modelId = model.id

  useEffect(() => {
    const key = ++runs.current
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    const startedAt = Date.now()
    setRun({ key, minMs: reduced ? NO_DELAY : ROW_MIN_MS, startedAt, inputs: {}, settledAt: {}, clock: startedAt })
    let live = true
    const settle = (patch: Inputs) => {
      if (!live) return
      const now = Date.now()
      const at = Object.fromEntries(Object.keys(patch).map((k) => [k, now]))
      setRun((r) => (r?.key === key
        ? { ...r, inputs: { ...r.inputs, ...patch }, settledAt: { ...r.settledAt, ...at }, clock: Math.max(r.clock, now) }
        : r))
    }
    const { reprobe, runSpeedTest } = latest.current
    // A failed probe falls back to the context's last one, read once the probe has answered.
    const probe = reprobe().catch(() => null).then((p) => p ?? latest.current.probe)
    void probe.then((p) => settle({ probe: p }))
    if (internet) {
      // Only this run's test counts: a failed one leaves the speed rows unknown, never the stored older result.
      void runSpeedTest().catch(() => null).then((s) => settle({ speed: s && { ...s, at: Timestamp.now() } }))
    } else {
      const scan = lanScan(SCAN_MS).catch(() => null)
      Promise.all([scan, loomKey(loomId), probe]).then(
        ([beacons, k, p]) => settle({ sameNetwork: beacons && p ? beaconsFor(beacons, k, p.networkId).length > 0 : null }),
        () => settle({ sameNetwork: null }),
      )
    }
    modelDiskUsage().then((files) => files.find((f) => f.modelId === modelId)?.bytes ?? 0, () => 0)
      .then((bytes) => settle({ onDiskGB: bytes / GIB }))
    return () => {
      live = false
    }
  }, [loomId, internet, modelId, round])

  const inputs = run?.inputs
  const soFar = useMemo(() => evaluateChecks({
    network: loom.network, layout: loom.layout, minimums: loom.minimums, model,
    machine: inputs?.probe ? { ...inputs.probe, speed: inputs.speed ?? null } : NO_MACHINE,
    modelOnDiskGB: inputs?.onDiskGB ?? 0, sameNetwork: inputs?.sameNetwork ?? null,
    speedError: internet && inputs?.speed === null,
    scanError: !internet && inputs?.sameNetwork === null,
  }), [loom.network, loom.layout, loom.minimums, model, inputs, internet])
  const order = soFar.rows.map((r) => r.id)
  const probe = inputs?.probe
  const ended = probe === null
  const { phases, next } = run && !ended ? phasesAt(run, order) : IDLE

  // Wakes the run when the row now testing has had its minimum time.
  const key = run?.key
  useEffect(() => {
    if (key === undefined || next === null) return
    const timer = setTimeout(
      () => setRun((r) => (r?.key === key ? { ...r, clock: Math.max(r.clock, next, Date.now()) } : r)),
      next - Date.now(),
    )
    return () => clearTimeout(timer)
  }, [key, next])

  const rerun = useCallback(() => setRound((n) => n + 1), [])
  const complete = !!inputs && settled(inputs, internet ? ['probe', 'speed', 'onDiskGB'] : ['probe', 'sameNetwork', 'onDiskGB'])
  const evaluation = complete && probe ? soFar : null
  const appVersion = ctx.snapshot?.appVersion ?? null
  const speed = internet ? (inputs?.speed ?? null) : null
  const machine = useMemo<MachineSnapshot | null>(
    () => (evaluation && probe && appVersion !== null ? { ...probe, speed, appVersion } : null),
    [evaluation, probe, speed, appVersion],
  )
  const running = !run || (!ended && (!complete || order.some((id) => phases[id] !== 'done')))
  return { evaluation, machine, phases, running, rerun, rows: soFar.rows }
}
