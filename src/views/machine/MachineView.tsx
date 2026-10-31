// This machine: the hardware the probe found, the network and its speed test, the memory each running loom takes,
// the model configuration per loom, and the model files on disk.
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Icon } from '../../components/Icon'
import type { ProbeResult } from '../../ipc/commands'
import { announce } from '../common/announce'
import { gbText, whenLabel } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms, type LoomsState, type MyLoom } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { threadVar } from '../common/threads'
import { ConfigCard } from './ConfigCard'

const GIB = 2 ** 30   // model files on disk are counted in GiB, like the probe's freeDiskGB
const CUDA_PACK = 'engine:cuda'   // the on-demand CUDA engine's download, reported like a model's

function Spec({ probe }: { probe: ProbeResult }) {
  const gpu = probe.vramGB !== null
  return (
    <dl className="spec">
      <div className="kv"><dt>CPU</dt><dd>{probe.cpuCores} cores<small>{probe.cpuModel}</small></dd></div>
      <div className="kv">
        <dt>
          GPU{' '}
          {gpu && probe.unifiedMemory && (
            <Hint about="GPU memory">
              The GPU can use up to {gbText(probe.vramGB ?? 0)} of the {gbText(probe.ramGB)} GB unified memory.
            </Hint>
          )}
        </dt>
        <dd>{gpu ? <>{gbText(probe.vramGB ?? 0)} GB{probe.gpuModel && <small>{probe.gpuModel}</small>}</> : 'None'}</dd>
      </div>
      <div className="kv"><dt>Memory</dt><dd>{gbText(probe.ramGB)} GB<small>{probe.unifiedMemory ? 'unified' : 'RAM'}</small></dd></div>
      <div className="kv"><dt>System</dt><dd>{probe.osVersion}</dd></div>
      <div className="kv"><dt>Disk</dt><dd>{gbText(probe.freeDiskGB)} GB<small>free</small></dd></div>
    </dl>
  )
}

function Network({ networkName }: { networkName: string | null }) {
  const { speed, speedTesting, speedError, runSpeedTest } = useMachine()
  const button = useRef<HTMLButtonElement>(null)
  const asked = useRef(false)   // this view started the running test: focus and announce when it ends

  useEffect(() => {
    if (speedTesting || !asked.current) return
    asked.current = false
    button.current?.focus()
    announce(speedError ?? 'Speed test done')
  }, [speedTesting, speedError])

  const run = () => {
    asked.current = true
    void runSpeedTest()
  }
  const val = (v: number | undefined) => (speedTesting ? <span className="spin" /> : v ?? '–')

  return (
    <section className="section">
      <div className="section-head"><h2>Network</h2></div>
      <div className="speed">
        <dl className="stats">
          {networkName !== null && (
            <div className="kv">
              <dt>Local network <Hint about="the local network">Local-network looms are found on this network.</Hint></dt>
              <dd>{networkName}</dd>
            </div>
          )}
          <div className="kv"><dt>Download</dt><dd>{val(speed?.downMbps)} <small>Mbps</small></dd></div>
          <div className="kv"><dt>Upload</dt><dd>{val(speed?.upMbps)} <small>Mbps</small></dd></div>
          <div className="kv"><dt>Latency</dt><dd>{val(speed?.latencyMs)} <small>ms</small></dd></div>
        </dl>
        <div className="inline-row">
          <button type="button" className="btn btn--glass btn--sm" ref={button} disabled={speedTesting} onClick={run}>
            {speedTesting ? <><i className="spin" />Testing…</> : <><Icon name="refresh" size={15} />{speed ? 'Run again' : 'Run test'}</>}
          </button>
          <span className="speed__when">{speedTesting ? '' : speed ? whenLabel(speed.at.toDate()) : 'Not tested'}</span>
        </div>
      </div>
      {speedError && <p className="hint is-warn">{speedError}</p>}
    </section>
  )
}

/** What the running looms take of the usable model memory; paused and closed looms take nothing. */
function Memory({ usableGB, mine }: { usableGB: number; mine: MyLoom[] }) {
  const given = mine.flatMap(({ loom, config }) => (loom.status === 'open' && config ? [{ loom, config }] : []))
  const running = given.filter((g) => !g.config.paused)
  const paused = given.filter((g) => g.config.paused)
  // In whole tenths of a GB, never raw floats.
  const usedT = running.reduce((n, g) => n + Math.round(g.config.memoryGB * 10), 0)
  const leftT = Math.round(usableGB * 10) - usedT
  const used = gbText(usedT / 10)
  const usable = gbText(usableGB)
  const list = running.map((g) => `${g.loom.name} ${gbText(g.config.memoryGB)} GB`).join(', ')
  const item = (key: string, flex: number, label: string, gb: number, color: string | null, cls = '') => (
    <div key={key} className={`segs__item${cls}`} style={{ flexGrow: flex, ...(color && { '--c': color }) } as CSSProperties}>
      <span className="segs__bar" />
      <span className="segs__cap"><b>{label}</b> {gbText(gb)} GB</span>
    </div>
  )
  return (
    <section className="section">
      <div className="section-head">
        <div className="label-row">
          <h2>Memory</h2>
          <Hint about="memory">What each running loom may use. Paused looms give theirs back.</Hint>
        </div>
      </div>
      <p className="mem-line">
        <b>{used} GB</b> of {usable} GB{' '}
        <Hint about="usable memory">Macs count 75% of memory, other machines 60% of RAM or all of their VRAM.</Hint>
        {' '}while running{paused.length > 0 && ` · paused: ${paused.map((g) => g.loom.name).join(', ')}`}
      </p>
      <div className="segs" role="img" aria-label={`${used} of ${usable} GB given${list ? `: ${list}` : ''}`}>
        {running.map((g) => item(g.loom.id, g.config.memoryGB, g.loom.name, g.config.memoryGB, threadVar(g.loom.modelId)))}
        {leftT > 0 && item('free', leftT / 10, 'Free', leftT / 10, null, ' is-free')}
      </div>
      {leftT < 0 && <p className="hint is-warn mem-note">Over by {gbText(-leftT / 10)} GB. Lower one or pause it.</p>}
    </section>
  )
}

type Progress = LoomsState['progress'][string]

/** A running download's "x of y GB", `size` defaulting to its total; null when none runs. */
function downloading(p: Progress | undefined, sizeGB?: number): { gb: number; text: string } | null {
  if (!p || p.total <= 0 || p.bytes >= p.total) return null
  const size = sizeGB ?? p.total / GIB
  const done = (size * p.bytes) / p.total
  return { gb: done, text: `${gbText(done)} of ${gbText(size)} GB` }
}

/** A model's bytes on this machine, in GB: its download while one runs, else its file. */
function onDisk(modelId: string, sizeGB: number | undefined, looms: Pick<LoomsState, 'progress' | 'diskUsage'>): { gb: number; text: string } {
  const running = downloading(looms.progress[modelId], sizeGB)
  if (running) return running
  const gb = (looms.diskUsage.find((f) => f.modelId === modelId)?.bytes ?? 0) / GIB
  return { gb, text: `${gbText(gb)} GB` }
}

function Disk({ freeDiskGB, looms }: { freeDiskGB: number; looms: LoomsState }) {
  const rows = looms.mine.map(({ loom, model }) => ({ loom, model, disk: onDisk(loom.modelId, model?.sizeGB, looms) }))
  // A model several looms use is one file.
  const byModel = new Map(rows.map((r) => [r.loom.modelId, r.disk.gb]))
  const total = [...byModel.values()].reduce((n, gb) => n + gb, 0)
  // Not a model: shown while it downloads, left out of the total.
  const engine = downloading(looms.progress[CUDA_PACK])
  return (
    <section className="section">
      <div className="section-head"><h2>Model files on disk</h2></div>
      <div className="table-wrap">
        <table className="disk">
          <thead>
            <tr><th scope="col">Loom</th><th scope="col">Model</th><th scope="col" style={{ textAlign: 'right' }}>On disk</th></tr>
          </thead>
          <tbody>
            {rows.map(({ loom, model, disk }) => (
              <tr key={loom.id}>
                <th scope="row">{loom.name}</th>
                <td className="num">{model?.name ?? loom.modelId}, full copy</td>
                <td className="size num">{disk.text}</td>
              </tr>
            ))}
            {engine && (
              <tr>
                <th scope="row" colSpan={2}>GPU engine</th>
                <td className="size num">{engine.text}</td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              <td className="muted" style={{ fontWeight: 400 }}>{gbText(freeDiskGB)} GB free</td>
              <td className="size num">{gbText(total)} GB</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  )
}

export function MachineView() {
  const { probe, probeError, reprobe } = useMachine()
  const looms = useLooms()
  const [reprobing, setReprobing] = useState(false)
  const online = probe !== null && probe.networkId !== null

  async function tryAgain() {
    setReprobing(true)
    try {
      await reprobe()
    } finally {
      setReprobing(false)
    }
  }

  return (
    <>
      <header className="view-head">
        <div>
          {probe && (
            <p className="eyebrow"><span className={online ? 'online' : 'online is-offline'} />{online ? 'Online' : 'Offline'}</p>
          )}
          <div className="title"><h1 tabIndex={-1}>{probe?.name ?? 'This machine'}</h1></div>
        </div>
      </header>
      {probeError && (
        <div className="inline-row">
          <p className="hint is-warn">Couldn’t read this machine.</p>
          <button type="button" className="btn btn--glass btn--sm" disabled={reprobing} onClick={() => void tryAgain()}>Try again</button>
        </div>
      )}
      {probe && (
        <>
          <Spec probe={probe} />
          <Network networkName={probe.networkName} />
          <Memory usableGB={probe.usableModelMemoryGB} mine={looms.mine} />
          <section className="section">
            <div className="section-head"><h2>Model configuration</h2><span className="hint">per loom</span></div>
            <div>
              {looms.ready && looms.mine.length === 0 && <p className="hint">No looms yet.</p>}
              {looms.mine.map((entry) => <ConfigCard key={entry.loom.id} entry={entry} />)}
            </div>
          </section>
          <Disk freeDiskGB={probe.freeDiskGB} looms={looms} />
        </>
      )}
    </>
  )
}
