import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { modelById } from '../../catalogue/catalogue'
import { minimumUsableGB } from '../../checks/memory'
import { saveConfig } from '../../data/configs'
import { getMachine, saveMachine } from '../../data/machines'
import type { Loom, MachineDoc, ModelConfig } from '../../data/types'
import type { SpeedResult } from '../../ipc/commands'
import { clearMocks, mockCommands, sampleIdentity, sampleProbe } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { apple36, cpu16, internetPublic, lanPublic, models, nvidia, privateLoom, splitPublic } from '../common/fixtures'
import { whenLabel } from '../common/format'
import type { MyLoom } from '../common/LoomsContext'
import { MachineProvider } from '../common/MachineContext'
import { renderView } from '../common/test-utils'
import { MachineView } from './MachineView'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.0' }))
vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/configs', () => ({ subscribeConfigs: vi.fn(), saveConfig: vi.fn() }))
vi.mock('../../data/machines', () => ({ getMachine: vi.fn(), saveMachine: vi.fn() }))

const UID = 'u-mira'
const SMALL = models[0]
const LARGE = models[1]
/** `splitPublic`'s own model, 13.6 GB, at a 16 GB RAM minimum: a floor of 9.6 GB. */
const GPT_OSS = modelById(splitPublic.modelId)!
const splitLow: Loom = { ...splitPublic, minimums: { ...splitPublic.minimums, gpu: 'none', vramGB: null, ramGB: 16 } }

const at = Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12))
const stored: MachineDoc = { ...apple36, nodeId: sampleIdentity.nodeId, createdAt: at, updatedAt: at }

const config = (o: Partial<ModelConfig> = {}): ModelConfig => ({
  memoryGB: 9.6, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: Timestamp.fromMillis(0), ...o,
})
const my = (loom: Loom, o: Partial<MyLoom> = {}): MyLoom => ({
  loom, role: 'member', model: loom.modelId === LARGE.id ? LARGE : SMALL, config: config(), runtime: null, ...o,
})
const probeOf = ({ speed: _speed, appVersion: _appVersion, ...probe }: typeof apple36) => probe

/** A spec or stat item: the `dd` text without its `small`, and the `small`. */
function spec(label: string): { value: string; small: string | null } {
  const dt = screen.getAllByRole('term').find((t) => t.firstChild?.textContent?.trim() === label)
  if (!dt) throw new Error(`No item ${label}`)
  const dd = dt.nextElementSibling as HTMLElement
  const small = dd.querySelector('small')?.textContent ?? null
  const all = dd.textContent ?? ''
  return { value: all.slice(0, all.length - (small?.length ?? 0)).trim(), small }
}
const hasSpec = (label: string) => screen.queryAllByRole('term').some((t) => t.firstChild?.textContent?.trim() === label)
const statDd = (label: string) =>
  screen.getAllByRole('term').find((t) => t.firstChild?.textContent?.trim() === label)?.nextElementSibling as HTMLElement
const card = (name: string) => screen.getByRole('heading', { level: 3, name }).closest('article') as HTMLElement
/** Lets the mocked saveConfig settle, with the clock stopped. */
const flush = () => act(async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
})

beforeEach(() => {
  vi.mocked(useSession).mockReturnValue({ user: { uid: UID } as User, displayName: 'Mira Lindqvist', identity: sampleIdentity })
  vi.mocked(saveConfig).mockResolvedValue(undefined)
  vi.mocked(getMachine).mockResolvedValue(stored)
  vi.mocked(saveMachine).mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.resetAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('shows hardware from the probe and the Apple GPU hint', () => {
  renderView(<MachineView />)
  expect(screen.getByRole('heading', { level: 1, name: 'Mira’s MacBook Pro' })).toBeInTheDocument()
  expect(screen.getByText('Online').querySelector('.online')).not.toBeNull()
  expect(spec('CPU')).toEqual({ value: '12 cores', small: 'Apple M3 Pro' })
  expect(spec('GPU')).toEqual({ value: '27 GB', small: '18-core GPU' })
  expect(screen.getByRole('button', { name: 'About GPU memory' })).toHaveAccessibleDescription(
    'The GPU can use up to 27 of the 36 GB unified memory.',
  )
  expect(spec('Memory')).toEqual({ value: '36 GB', small: 'unified' })
  expect(spec('System')).toEqual({ value: '15.4', small: null })
  expect(spec('Disk')).toEqual({ value: '412 GB', small: 'free' })
  cleanup()

  // An NVIDIA machine: VRAM, RAM, no unified-memory hint.
  renderView(<MachineView />, { machine: { probe: probeOf(nvidia), snapshot: nvidia } })
  expect(spec('GPU')).toEqual({ value: '24 GB', small: 'NVIDIA GeForce RTX 4090' })
  expect(screen.queryByRole('button', { name: 'About GPU memory' })).not.toBeInTheDocument()
  expect(spec('Memory')).toEqual({ value: '64 GB', small: 'RAM' })
  expect(spec('System')).toEqual({ value: 'Windows 11', small: null })
  cleanup()

  // No GPU, and no network: Offline.
  renderView(<MachineView />, { machine: { probe: { ...probeOf(cpu16), networkId: null }, snapshot: { ...cpu16, networkId: null } } })
  expect(spec('GPU')).toEqual({ value: 'None', small: null })
  expect(screen.getByText('Offline').querySelector('.online.is-offline')).not.toBeNull()
  expect(screen.queryByText('Online')).not.toBeInTheDocument()
})

it('hides Local network when networkName is null', () => {
  renderView(<MachineView />)
  expect(spec('Local network').value).toBe('Home-5G')
  expect(spec('Download')).toEqual({ value: '480', small: 'Mbps' })
  expect(spec('Upload')).toEqual({ value: '42', small: 'Mbps' })
  expect(spec('Latency')).toEqual({ value: '18', small: 'ms' })
  cleanup()

  renderView(<MachineView />, { machine: { probe: { ...sampleProbe, networkName: null } } })
  expect(hasSpec('Local network')).toBe(false)
  expect(spec('Download').value).toBe('480')
})

it('Run again shows spinners, then the new values and announces', async () => {
  let finish: (s: SpeedResult) => void = () => {}
  mockCommands({ speed_test: () => new Promise<SpeedResult>((resolve) => { finish = resolve }) })
  const { user } = renderView(<MachineProvider uid={UID}><MachineView /></MachineProvider>)
  await screen.findByRole('heading', { level: 1, name: 'Mira’s MacBook Pro' })
  await waitFor(() => expect(spec('Download').value).toBe('480'))
  expect(screen.getByText(whenLabel(at.toDate()))).toHaveClass('speed__when')

  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(screen.getByRole('button', { name: 'Testing…' })).toBeDisabled()
  for (const label of ['Download', 'Upload', 'Latency']) expect(statDd(label).querySelector('.spin')).not.toBeNull()
  expect(announce).not.toHaveBeenCalled()

  await act(async () => finish({ downMbps: 512, upMbps: 48, latencyMs: 15 }))
  await waitFor(() => expect(spec('Download').value).toBe('512'))
  expect(spec('Upload').value).toBe('48')
  expect(spec('Latency').value).toBe('15')
  expect(document.querySelector('.speed .spin')).toBeNull()
  const again = screen.getByRole('button', { name: 'Run again' })
  expect(again).toBeEnabled()
  await waitFor(() => expect(again).toHaveFocus())
  expect(announce).toHaveBeenCalledWith('Speed test done')
  expect(screen.getByText(/^Today, \d\d:\d\d$/)).toHaveClass('speed__when')
})

it('speed failure shows the warning and keeps old values', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  mockCommands({ speed_test: () => Promise.reject({ code: 'error', message: 'relay unreachable' }) })
  const { user } = renderView(<MachineProvider uid={UID}><MachineView /></MachineProvider>)
  await waitFor(() => expect(spec('Download').value).toBe('480'))

  await user.click(screen.getByRole('button', { name: 'Run again' }))
  const warning = await screen.findByText('Couldn’t reach the Shareloom server.')
  expect(warning).toHaveClass('hint', 'is-warn')
  expect(spec('Download').value).toBe('480')
  expect(spec('Upload').value).toBe('42')
  expect(spec('Latency').value).toBe('18')
  expect(screen.getByText(whenLabel(at.toDate()))).toHaveClass('speed__when')
  const again = screen.getByRole('button', { name: 'Run again' })
  expect(again).toBeEnabled()
  await waitFor(() => expect(again).toHaveFocus())
  expect(announce).not.toHaveBeenCalledWith('Speed test done')
})

it('says Not tested and Run test before the first speed test', async () => {
  const runSpeedTest = vi.fn(async () => null)
  const { user } = renderView(<MachineView />, { machine: { speed: null, snapshot: { ...apple36, speed: null }, runSpeedTest } })
  expect(screen.getByText('Not tested')).toHaveClass('speed__when')
  expect(spec('Download').value).toBe('–')
  await user.click(screen.getByRole('button', { name: 'Run test' }))
  expect(runSpeedTest).toHaveBeenCalledOnce()
})

it('probe error offers Try again', async () => {
  const reprobe = vi.fn(async () => null)
  const { user } = renderView(<MachineView />, { machine: { probe: null, snapshot: null, probeError: 'probe failed', reprobe } })
  expect(screen.getByRole('heading', { level: 1, name: 'This machine' })).toBeInTheDocument()
  expect(screen.getByText('Couldn’t read this machine.')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Try again' }))
  expect(reprobe).toHaveBeenCalledOnce()
})

it('memory line sums running looms, lists paused ones and warns when over', () => {
  const mine = [
    my(internetPublic, { config: config({ memoryGB: 9 }) }),
    my(lanPublic, { config: config({ memoryGB: 12, paused: true }) }),
  ]
  renderView(<MachineView />, { looms: { mine } })
  const line = document.querySelector('.mem-line') as HTMLElement
  expect(within(line).getByText('9 GB', { selector: 'b' })).toBeInTheDocument()
  expect(line).toHaveTextContent(/of 27 GB/)
  expect(line).toHaveTextContent(/while running · paused: Kreuzberg Flatshare$/)
  expect(within(line).getByRole('button', { name: 'About usable memory' })).toHaveAccessibleDescription(
    'Macs count 75% of memory, other machines 60% of RAM or all of their VRAM.',
  )
  expect(screen.getByRole('button', { name: 'About memory' })).toHaveAccessibleDescription(
    'What each running loom may use. Paused looms give theirs back.',
  )
  expect(screen.getByRole('img', { name: '9 of 27 GB given: Translators’ Guild 9 GB' })).toBeInTheDocument()
  expect([...document.querySelectorAll('.segs__cap')].map((c) => c.textContent)).toEqual(['Translators’ Guild 9 GB', 'Free 18 GB'])
  expect(document.querySelector('.mem-note')).toBeNull()
  cleanup()

  renderView(<MachineView />, { looms: { mine: [...mine, my(privateLoom, { config: config({ memoryGB: 20 }) })] } })
  expect(within(document.querySelector('.mem-line') as HTMLElement).getByText('29 GB', { selector: 'b' })).toBeInTheDocument()
  expect(document.querySelector('.segs__item.is-free')).toBeNull()
  expect(screen.getByText('Over by 2 GB. Lower one or pause it.')).toHaveClass('hint', 'is-warn', 'mem-note')
})

it('memory slider is bounded by memoryBounds and saves debounced', async () => {
  vi.useFakeTimers()
  renderView(<MachineView />, { looms: { mine: [my(lanPublic)] } })
  const c = card('Kreuzberg Flatshare')
  const memory = within(c).getByRole('slider', { name: 'Memory to give' })
  expect(memory).toHaveAttribute('min', '9.6')
  expect(memory).toHaveAttribute('max', '27')
  expect(memory).toHaveAttribute('step', '0.1')
  expect(memory).toHaveValue('9.6')
  expect(memory).toBeEnabled()
  const gpu = within(c).getByRole('slider', { name: 'GPU use cap' })
  expect(gpu).toHaveAttribute('min', '10')
  expect(gpu).toHaveAttribute('max', '100')
  expect(gpu).toHaveAttribute('step', '5')
  expect(within(c).getByRole('button', { name: 'About the GPU cap' })).toBeInTheDocument()

  fireEvent.change(memory, { target: { value: '12.5' } })
  expect(within(c).getByText('12.5 GB', { selector: 'output' })).toBeInTheDocument()
  act(() => vi.advanceTimersByTime(200))
  fireEvent.change(memory, { target: { value: '20.3' } })
  expect(within(c).getByText('20.3 GB', { selector: 'output' })).toBeInTheDocument()
  act(() => vi.advanceTimersByTime(399))
  expect(saveConfig).not.toHaveBeenCalled()
  act(() => vi.advanceTimersByTime(1))
  expect(saveConfig).toHaveBeenCalledOnce()
  expect(saveConfig).toHaveBeenCalledWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 20.3, gpuCapPct: 80, runWhen: 'always', paused: false,
  })

  fireEvent.change(gpu, { target: { value: '55' } })
  expect(within(c).getByText('55%', { selector: 'output' })).toBeInTheDocument()
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenCalledTimes(2)
  expect(saveConfig).toHaveBeenLastCalledWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 20.3, gpuCapPct: 55, runWhen: 'always', paused: false,
  })
})

it('a split internet loom’s memory slider follows the lan rule', () => {
  renderView(<MachineView />, { looms: { mine: [my(splitPublic)] } })
  const c = card('Night Owls Inference')
  expect(within(c).getByRole('slider', { name: 'Memory to give' })).toHaveAttribute('min', String(minimumUsableGB(splitPublic.minimums)))
  expect(within(c.querySelector('.card__meta') as HTMLElement).getByText('Internet · Split')).toBeInTheDocument()
  expect(within(c).queryByText(/Full copy/)).not.toBeInTheDocument()
  expect(within(c).getByText('Layers follow the memory you give.')).toHaveClass('hint')
})

it('a split internet card offers the whole model when this machine can hold it', () => {
  vi.useFakeTimers()
  renderView(<MachineView />, {
    looms: { mine: [my(splitLow, { model: GPT_OSS })] }, machine: { probe: probeOf(apple36), snapshot: apple36 },
  })
  const c = card(splitLow.name)
  const slider = within(c).getByRole('slider', { name: 'Memory to give' })
  expect(slider).toHaveValue('9.6')
  expect(within(c).getByText('Layers follow the memory you give.')).toHaveClass('hint')
  expect(within(c).getByText('13.6 GB holds the whole model.')).toHaveClass('hint')
  expect(within(c).queryByText('Holds the whole model.')).not.toBeInTheDocument()

  fireEvent.click(within(c).getByRole('button', { name: 'Give 13.6 GB' }))
  expect(slider).toHaveValue('13.6')
  expect(within(c).getByText('13.6 GB', { selector: 'output' })).toBeInTheDocument()
  // The button has gone, so the keyboard stays on the control it moved.
  expect(slider).toHaveFocus()
  expect(within(c).getByText('Holds the whole model.')).toHaveClass('hint')
  expect(within(c).queryByText('13.6 GB holds the whole model.')).not.toBeInTheDocument()
  expect(within(c).queryByRole('button', { name: /^Give/ })).not.toBeInTheDocument()
  expect(within(c).getByText('Layers follow the memory you give.')).toHaveClass('hint')

  // Saved like the slider: debounced.
  act(() => vi.advanceTimersByTime(399))
  expect(saveConfig).not.toHaveBeenCalled()
  act(() => vi.advanceTimersByTime(1))
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith(UID, sampleIdentity.machineId, splitLow.id, {
    memoryGB: 13.6, gpuCapPct: 80, runWhen: 'always', paused: false,
  })

  // The lines follow the slider both ways.
  fireEvent.change(slider, { target: { value: '13.5' } })
  expect(within(c).getByText('13.6 GB holds the whole model.')).toHaveClass('hint')
  expect(within(c).getByRole('button', { name: 'Give 13.6 GB' })).toHaveClass('btn', 'btn--glass', 'btn--xs')
  fireEvent.change(slider, { target: { value: '13.6' } })
  expect(within(c).getByText('Holds the whole model.')).toHaveClass('hint')
})

it('a split internet card covers from the model’s memory exactly, and offers with no margin', () => {
  // Giving exactly the model's memory: it covers.
  renderView(<MachineView />, { looms: { mine: [my(splitLow, { model: GPT_OSS, config: config({ memoryGB: 13.6 }) })] } })
  expect(within(card(splitLow.name)).getByText('Holds the whole model.')).toHaveClass('hint')
  expect(within(card(splitLow.name)).queryByRole('button', { name: /^Give/ })).not.toBeInTheDocument()
  cleanup()

  // Usable memory exactly the model's: the slider reaches it, so the offer stands.
  renderView(<MachineView />, {
    looms: { mine: [my(splitLow, { model: GPT_OSS })] }, machine: { probe: { ...probeOf(apple36), usableModelMemoryGB: 13.6 } },
  })
  expect(within(card(splitLow.name)).getByRole('button', { name: 'Give 13.6 GB' })).toBeInTheDocument()
  cleanup()

  // The M2 Pro on Qwen3.8: inside the default's margin, but a click is a person's decision.
  const qwen38 = modelById('qwen3.8-27b-q4km')!
  renderView(<MachineView />, {
    looms: { mine: [my({ ...splitLow, modelId: qwen38.id }, { model: qwen38 })] }, machine: { probe: { ...probeOf(apple36), usableModelMemoryGB: 24 } },
  })
  expect(within(card(splitLow.name)).getByText('22.2 GB holds the whole model.')).toHaveClass('hint')
  expect(within(card(splitLow.name)).getByRole('button', { name: 'Give 22.2 GB' })).toBeInTheDocument()
})

it('a split internet card’s offer never goes below the slider’s minimum', () => {
  vi.useFakeTimers()
  // Settings raised the minimums over the model: 32 GB of RAM floors the slider at 19.2 GB, over this 13.6 GB model.
  const raised: Loom = { ...splitLow, minimums: { ...splitLow.minimums, ramGB: 32 } }
  renderView(<MachineView />, {
    looms: { mine: [my(raised, { model: GPT_OSS })] }, machine: { probe: probeOf(apple36), snapshot: apple36 },
  })
  const c = card(raised.name)
  expect(within(c).getByRole('slider', { name: 'Memory to give' })).toHaveAttribute('min', '19.2')
  expect(within(c).getByText('19.2 GB holds the whole model.')).toHaveClass('hint')

  fireEvent.click(within(c).getByRole('button', { name: 'Give 19.2 GB' }))
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith(UID, sampleIdentity.machineId, raised.id, {
    memoryGB: 19.2, gpuCapPct: 80, runWhen: 'always', paused: false,
  })
})

it('a split internet card has no offer when this machine can’t hold the model', () => {
  renderView(<MachineView />, { looms: { mine: [my(splitLow, { model: GPT_OSS })] }, machine: { probe: probeOf(cpu16), snapshot: cpu16 } })
  const c = card(splitLow.name)
  expect(within(c).getByRole('slider', { name: 'Memory to give' })).toBeEnabled()
  expect(within(c).getByText('Layers follow the memory you give.')).toHaveClass('hint')
  expect(within(c).queryByText(/holds the whole model/i)).not.toBeInTheDocument()
  expect(within(c).queryByRole('button', { name: /^Give/ })).not.toBeInTheDocument()
})

it('a split internet card offers nothing while this machine is below the loom’s minimums', () => {
  // Enough for the 7.3 GB model, but not the 16 GB this loom asks: the slider is disabled.
  renderView(<MachineView />, { looms: { mine: [my(splitPublic, { config: config({ memoryGB: 6 }) })] }, machine: { probe: probeOf(cpu16), snapshot: cpu16 } })
  const c = card(splitPublic.name)
  expect(within(c).getByRole('slider', { name: 'Memory to give' })).toBeDisabled()
  expect(within(c).getByText('This machine can’t give the 16 GB this loom needs.')).toHaveClass('hint', 'is-warn')
  expect(within(c).queryByText(/holds the whole model/i)).not.toBeInTheDocument()
  expect(within(c).queryByRole('button', { name: /^Give/ })).not.toBeInTheDocument()
})

it('only a split internet card explains memory to give and offers the whole model', () => {
  const lanSmall: Loom = { ...lanPublic, modelId: SMALL.id }
  renderView(<MachineView />, { looms: { mine: [my(splitLow, { model: GPT_OSS }), my(lanSmall), my(internetPublic)] } })
  expect(within(card(splitLow.name)).getByRole('button', { name: 'About memory to give' }))
    .toHaveAccessibleDescription('What this loom may use here while this machine serves. Standing by uses none of it.')
  for (const loom of [lanSmall, internetPublic]) {
    const c = card(loom.name)
    expect(within(c).queryByRole('button', { name: 'About memory to give' })).not.toBeInTheDocument()
    expect(within(c).queryByText(/holds the whole model/i)).not.toBeInTheDocument()
    expect(within(c).queryByRole('button', { name: /^Give/ })).not.toBeInTheDocument()
  }
})

it('a rejected save shows Couldn’t save and keeps the value', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(saveConfig).mockRejectedValueOnce(new Error('offline'))
  renderView(<MachineView />, { looms: { mine: [my(lanPublic)] } })
  const c = card('Kreuzberg Flatshare')
  fireEvent.change(within(c).getByRole('slider', { name: 'Memory to give' }), { target: { value: '14' } })
  act(() => vi.advanceTimersByTime(400))
  await flush()
  expect(within(c).getByText('Couldn’t save. Try again.')).toHaveClass('hint', 'is-warn')
  expect(within(c).getByText('14 GB', { selector: 'output' })).toBeInTheDocument()
  expect(within(c).getByRole('slider', { name: 'Memory to give' })).toHaveValue('14')
})

it('slider disabled with the warning when the machine is below the loom', () => {
  const bigInternet: Loom = { ...internetPublic, id: 'LM-7K3Q-92XD', name: 'Big Model Club', modelId: LARGE.id }
  renderView(<MachineView />, {
    looms: {
      mine: [
        my(internetPublic, { config: config({ memoryGB: 9 }) }),
        my(lanPublic, { runtime: { loomId: lanPublic.id, state: 'serving', load: 0.2, layers: [0, 31], isHead: false, error: null, usage: { day: '2026-10-31', requestsServed: 0, tokensServed: 0, requestsMade: 0 } } }),
        my(bigInternet, { config: config({ memoryGB: 27 }) }),
      ],
    },
  })
  const big = card('Big Model Club')
  expect(within(big).getByRole('slider', { name: 'Memory to give' })).toBeDisabled()
  expect(within(big).getByText('This machine can’t give the 38 GB this loom needs.')).toHaveClass('hint', 'is-warn')

  const internet = card('Translators’ Guild')
  expect(within(internet).getByRole('slider', { name: 'Memory to give' })).toBeEnabled()
  expect(within(internet).getByText('Full copy needs 7.3 GB')).toHaveClass('hint')
  expect(within(internet).getByText('Full copy')).toBeInTheDocument()
  expect(within(internet).getByText(SMALL.name)).toBeInTheDocument()
  expect(within(internet).getByText('Internet', { selector: '.net-chip' })).toBeInTheDocument()

  const lan = card('Kreuzberg Flatshare')
  expect(within(lan).getByText('Layers follow the memory you give.')).toHaveClass('hint')
  expect(within(lan).getByText('layers 0–31 of 64')).toBeInTheDocument()
  expect(within(lan).getByText('Local', { selector: '.net-chip' })).toBeInTheDocument()
  expect(within(lan).getByText('Serving', { selector: '.status' })).toBeInTheDocument()
})

it('when-to-run and pause save their spec values', () => {
  vi.useFakeTimers()
  renderView(<MachineView />, { looms: { mine: [my(lanPublic)] } })
  const c = card('Kreuzberg Flatshare')
  const when = within(c).getByRole('group', { name: 'When to run' })
  expect(within(when).getAllByRole('button').map((b) => b.textContent)).toEqual(['Always', 'Only when plugged in', 'Only when idle'])
  expect(within(c).getByText('Whenever this machine is on.')).toHaveClass('hint')

  fireEvent.click(within(when).getByRole('button', { name: 'Only when plugged in' }))
  expect(within(when).getByRole('button', { name: 'Only when plugged in' })).toHaveAttribute('aria-pressed', 'true')
  expect(within(c).getByText('Pauses on battery.')).toHaveClass('hint')

  const pause = within(c).getByRole('switch', { name: 'Pause in this loom' })
  expect(pause).not.toBeChecked()
  expect(within(c).getByRole('button', { name: 'About pausing' })).toHaveAccessibleDescription('Paused looms free their memory.')
  fireEvent.click(pause)
  expect(pause).toBeChecked()
  expect(within(c).getByText('Paused', { selector: '.status' })).toBeInTheDocument()

  expect(saveConfig).not.toHaveBeenCalled()
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenCalledOnce()
  expect(saveConfig).toHaveBeenCalledWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 9.6, gpuCapPct: 80, runWhen: 'plugged-in', paused: true,
  })

  fireEvent.click(within(when).getByRole('button', { name: 'Only when idle' }))
  expect(within(c).getByText('After 5 minutes without input.')).toHaveClass('hint')
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenLastCalledWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 9.6, gpuCapPct: 80, runWhen: 'idle', paused: true,
  })
})

it('a loom whose model is not in the catalogue has every config control disabled', () => {
  const newer: Loom = { ...lanPublic, id: 'LM-7K3Q-92XD', name: 'Newer Model', modelId: 'model-from-a-newer-app' }
  renderView(<MachineView />, { looms: { mine: [my(newer, { model: undefined, config: null })] } })
  const c = card('Newer Model')
  expect(within(c).getByRole('slider', { name: 'Memory to give' })).toBeDisabled()
  expect(within(c).getByRole('slider', { name: 'GPU use cap' })).toBeDisabled()
  for (const b of within(within(c).getByRole('group', { name: 'When to run' })).getAllByRole('button')) expect(b).toBeDisabled()
  expect(within(c).getByRole('switch', { name: 'Pause in this loom' })).toBeDisabled()
})

it('shows Downloaded models with the probe’s free disk', () => {
  renderView(<MachineView />)
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toBeInTheDocument()
  expect(screen.getByRole('table').querySelector('tfoot tr')).toHaveTextContent('412 GB free')
})
