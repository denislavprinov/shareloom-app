// This machine: the network and its speed test on the hero; the hardware the probe found and the memory each running
// loom takes on the sheet; the model configuration per loom and the downloaded models on the deck under it.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { gte } from '../../checks/memory'
import { artUrl, threadOf } from '../../components/art'
import { Card } from '../../components/Card'
import { DotNumeral } from '../../components/DotNumeral'
import { Icon } from '../../components/Icon'
import { Page } from '../../components/Page'
import { Segs } from '../../components/Segs'
import { Tile } from '../../components/Tile'
import type { ProbeResult } from '../../ipc/commands'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { gbText, osName, whenLabel } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms, type MyLoom } from '../common/LoomsContext'
import { machineMemory } from '../common/loomState'
import { useMachine } from '../common/MachineContext'
import { WAITS_FOR_ROOM } from '../common/status'
import { ConfigCard } from './ConfigCard'
import { ModelFiles } from './ModelFiles'

/**
 * The System tile's two lines from the core's label ("macOS 15.4", "Windows 11 Pro", "Linux (Ubuntu 24.04)"): the
 * version in dots, and the words above it. Only a number fits beside the tile's icon at 36 px.
 */
function systemOf({ os, osVersion }: Pick<ProbeResult, 'os' | 'osVersion'>): { sub: string; value: string } {
  const version = /\d[\d.]*/.exec(osVersion)?.[0]
  if (version === undefined) return { sub: osName(os), value: osVersion }
  return { sub: osVersion.replace(version, ' ').replace(/[()\s]+/g, ' ').trim() || osName(os), value: version }
}

function Tiles({ probe }: { probe: ProbeResult }) {
  const vram = probe.vramGB
  const system = systemOf(probe)
  return (
    <div className="tiles tiles--5">
      <Tile label="CPU" sub={probe.cpuModel} icon="cpu" tone="peach"><DotNumeral value={probe.cpuCores} unit="cores" size="m" /></Tile>
      <Tile
        label="GPU" sub={probe.gpuModel ?? undefined} icon="gpu" tone="peri"
        q={vram !== null && probe.unifiedMemory ? `The GPU can use up to ${gbText(vram)} of the ${gbText(probe.ramGB)} GB unified memory.` : undefined}
      >
        {vram !== null ? <DotNumeral value={gbText(vram)} unit="GB" size="m" /> : <DotNumeral value="None" size="m" />}
      </Tile>
      <Tile label="Memory" sub={probe.unifiedMemory ? 'unified' : 'RAM'} icon="ram" tone="lilac"><DotNumeral value={gbText(probe.ramGB)} unit="GB" size="m" /></Tile>
      <Tile label="System" sub={system.sub} icon="machine" tone="lemon"><DotNumeral value={system.value} size="m" /></Tile>
      <Tile label="Disk" sub="free" icon="disk" tone="mint"><DotNumeral value={gbText(probe.freeDiskGB)} unit="GB" size="m" /></Tile>
    </div>
  )
}

/** The hero's panel: the speed test's readings and the button that runs it. */
function NetPanel({ networkName }: { networkName: string | null }) {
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
  const reading = (label: string, value: number | undefined, unit: string) => (
    <div>
      <p className="netp__k">{label}</p>
      {speedTesting
        ? <span className="dn dn--m"><span className="spin" /><small> {unit}</small></span>
        : <DotNumeral value={value ?? '–'} unit={unit} size="m" />}
    </div>
  )

  return (
    <div className="netp gl">
      {networkName !== null && (
        <div className="netp__wide">
          <p className="netp__k">Local network <Hint about="the local network">Local-network looms are found on this network.</Hint></p>
          <span className="netp__name">{networkName}</span>
        </div>
      )}
      {reading('Download', speed?.downMbps, 'Mbps')}
      {reading('Upload', speed?.upMbps, 'Mbps')}
      {reading('Latency', speed?.latencyMs, 'ms')}
      <div className="netp__foot">
        <span className="hint">{speedTesting ? '' : speed ? whenLabel(speed.at.toDate()) : 'Not tested'}</span>
        <button type="button" className="btn btn--glass btn--s" ref={button} disabled={speedTesting} onClick={run}>
          {speedTesting ? <><i className="spin" />Testing…</> : <><Icon name="refresh" size={14} />{speed ? 'Run again' : 'Run test'}</>}
        </button>
      </div>
      {speedError && <p className="hint hint--warn netp__wide">{speedError}</p>}
    </div>
  )
}

/** What's behind the limit. A Mac's limit is its GPU's when that's under 80% of its memory; a PC with its own GPU says nothing here. */
function installedLine({ ramGB, vramGB, unifiedMemory, usableModelMemoryGB }: ProbeResult): string | null {
  const eighty = Math.floor(ramGB * 8) / 10   // RAM is in whole GiB, so this is a whole number of tenths
  if (unifiedMemory && !gte(usableModelMemoryGB, eighty)) {
    return `${gbText(ramGB)} GB installed: 80% would be ${gbText(eighty)} GB, this Mac’s GPU can use ${gbText(usableModelMemoryGB)} GB`
  }
  const ownGpu = !unifiedMemory && vramGB !== null && vramGB > 0
  return ownGpu ? null : `${gbText(ramGB)} GB installed. Looms can take up to 80%.`
}

const andList = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

/** What this machine's looms take of its limit. A loom held on my other machine or closed takes nothing, and isn't listed. */
function Memory({ probe, mine }: { probe: ProbeResult; mine: MyLoom[] }) {
  const { identity } = useSession()
  const here = identity === null ? [] : mine.filter((m) => m.loom.status === 'open' && m.member?.machineId === identity.machineId)
  const looms = here.map((m) => {
    const paused = m.config?.paused ?? false
    const waiting = m.runtime?.error === WAITS_FOR_ROOM
    return {
      key: m.loom.id, thread: threadOf(m.loom.modelId) ?? undefined, name: m.loom.name, gb: m.member?.givenMemoryGB ?? m.config?.memoryGB ?? null,
      paused, waiting, running: !paused && !waiting,
    }
  })
  const memory = machineMemory(looms, probe.usableModelMemoryGB)
  const live = looms.filter((l) => !l.paused)
  const used = gbText(memory.used)
  const limit = gbText(probe.usableModelMemoryGB)
  const list = live.map((l) => (l.gb === null ? l.name : `${l.name} ${gbText(l.gb)} GB`)).join(', ')
  const installed = installedLine(probe)
  const line = ['While running', memory.paused.length > 0 && `paused: ${memory.paused.join(', ')}`, installed].filter(Boolean).join(' · ')
  const waits = memory.waiting.length === 0 ? '' : ` ${andList(memory.waiting)} ${memory.waiting.length === 1 ? 'waits' : 'wait'} until then.`
  return (
    <section className="card">
      <div className="chead">
        <div className="chead__t">
          <h2 className="h">Memory</h2>
          <Hint about="memory">What each running loom may use. Paused looms give theirs back.</Hint>
        </div>
        <span className="row">
          <DotNumeral value={used} of={limit} unit="GB" size="s" />
          <Hint about="usable memory">Up to 80% of RAM. Macs stop at what the GPU can use. Machines with their own GPU give its memory in full, or 80% of RAM on the CPU.</Hint>
        </span>
      </div>
      <Segs
        ariaLabel={`${used} of ${limit} GB given${list && `: ${list}`}`}
        items={[
          ...live.map((l) => ({ key: l.key, label: l.name, gb: l.gb, kind: 'you' as const, thread: l.thread })),
          { key: 'free', label: 'Free', gb: memory.left, kind: 'free' as const },
        ]}
      />
      <p className="hint mem-note">{line}</p>
      {memory.overBy > 0 && <p className="hint hint--warn mem-note">Over by {gbText(memory.overBy)} GB. Pause one.{waits}</p>}
    </section>
  )
}

/** The dark ground under the sheet, for what this machine gives. */
function Deck({ children }: { children: ReactNode }) {
  return (
    <section className="deck">
      <img className="deck__art" src={artUrl('deck')} alt="" />
      {children}
    </section>
  )
}

export function MachineView() {
  const { probe, probeError, reprobe } = useMachine()
  const looms = useLooms()
  const [reprobing, setReprobing] = useState(false)
  const online = probe !== null && probe.networkId !== null
  const [first, ...rest] = (probe?.name ?? 'This machine').split(' ')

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
      <Page
        art="all" title={first} titleSecond={rest.join(' ') || undefined}
        eyebrow={probe && <><span className={online ? 'online' : 'online online--off'} aria-hidden="true" />{online ? 'Online' : 'Offline'}</>}
        side={probe && <NetPanel networkName={probe.networkName} />}
      >
        {probeError && (
          <Card>
            <div className="row row--between">
              <p className="hint hint--warn">Couldn’t read this machine.</p>
              <button type="button" className="btn btn--line btn--s" disabled={reprobing} onClick={() => void tryAgain()}>Try again</button>
            </div>
          </Card>
        )}
        {probe && (
          <>
            <Tiles probe={probe} />
            <Memory probe={probe} mine={looms.mine} />
          </>
        )}
      </Page>
      {probe && (
        <Deck>
          <div className="sec-head sec-head--on"><h2 className="h">Model configuration</h2><span className="hint">per loom</span></div>
          {looms.ready && looms.mine.length === 0 && <p className="hint">No looms yet.</p>}
          {looms.mine.length > 0 && <div className="cfgs">{looms.mine.map((entry) => <ConfigCard key={entry.loom.id} entry={entry} />)}</div>}
          <ModelFiles freeDiskGB={probe.freeDiskGB} />
        </Deck>
      )}
    </>
  )
}
