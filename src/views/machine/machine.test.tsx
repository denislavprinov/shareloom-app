import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { freeGB } from '../../checks/give'
import { threadOf } from '../../components/art'
import { saveConfig } from '../../data/configs'
import { getMachine, saveMachine } from '../../data/machines'
import type { Loom, MachineDoc, Member, ModelConfig } from '../../data/types'
import type { SpeedResult } from '../../ipc/commands'
import { clearMocks, mockCommands, sampleIdentity, sampleProbe } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { apple36, cpu16, internetPublic, lanPublic, members, models, nvidia, privateLoom, splitPublic } from '../common/fixtures'
import { whenLabel } from '../common/format'
import type { MyLoom } from '../common/LoomsContext'
import { MachineProvider } from '../common/MachineContext'
import { usedHereGB } from '../common/runtimeLooms'
import { WAITS_FOR_ROOM } from '../common/status'
import { renderView } from '../common/test-utils'
import { ConfigCard } from './ConfigCard'
import { MachineView } from './MachineView'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.0' }))
vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/configs', () => ({ subscribeConfigs: vi.fn(), saveConfig: vi.fn() }))
vi.mock('../../data/machines', () => ({ getMachine: vi.fn(), saveMachine: vi.fn() }))

const UID = 'u-mira'
const SMALL = models[0]
const LARGE = models[1]

const at = Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12))
const stored: MachineDoc = { ...apple36, nodeId: sampleIdentity.nodeId, createdAt: at, updatedAt: at }

const config = (o: Partial<ModelConfig> = {}): ModelConfig => ({
  memoryGB: 9.6, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: Timestamp.fromMillis(0), ...o,
})
/** My member doc on this machine, with what I gave. */
const given = (givenMemoryGB: number | undefined, o: Partial<Member> = {}): Member => ({
  ...members[1], machineId: sampleIdentity.machineId, givenMemoryGB, computePct: 80, ...o,
})
const my = (loom: Loom, o: Partial<MyLoom> = {}): MyLoom => ({
  loom, role: 'member', model: loom.modelId === LARGE.id ? LARGE : SMALL, config: config(), member: null, runtime: null, ...o,
})
const probeOf = ({ speed: _speed, appVersion: _appVersion, ...probe }: typeof apple36) => probe
/** A 16 GB PC with no GPU, as a member doc names it. */
const PC16: Member['machine'] = { ...members[1].machine, gpuModel: null, ramGB: 16, usableModelMemoryGB: 12.8 }
const runtimeOf = (l: Loom, o: Partial<NonNullable<MyLoom['runtime']>> = {}): NonNullable<MyLoom['runtime']> => ({
  loomId: l.id, state: 'serving', load: 0.2, layers: null, isHead: false, error: null,
  usage: { day: '2026-10-31', requestsServed: 0, tokensServed: 0, requestsMade: 0 }, ...o,
})

/** A hero reading: what the `.dn` holds beside its `small`, and the `small`. */
function dnParts(dn: Element): { value: string; small: string | null } {
  const small = dn.querySelector('small')?.textContent ?? null
  const all = dn.textContent ?? ''
  return { value: all.slice(0, all.length - (small?.length ?? 0)).trim(), small: small?.trim() ?? null }
}
const netKey = (label: string) => [...document.querySelectorAll('.netp .netp__k')].find((k) => k.firstChild?.textContent?.trim() === label)
/** One of the hero's readings: Download, Upload, Latency. */
function reading(label: string): { value: string; small: string | null } {
  const key = netKey(label)
  if (!key) throw new Error(`No reading ${label}`)
  return dnParts(key.nextElementSibling as Element)
}
/** A stat tile: the second line of its label, and its number. */
function tile(label: string): { sub: string | null; value: string; small: string | null } {
  const head = [...document.querySelectorAll('.tiles--5 .tile h3')].find((h) => h.firstElementChild?.textContent === label)
  if (!head) throw new Error(`No tile ${label}`)
  return { sub: head.children[1]?.textContent ?? null, ...dnParts((head.closest('.tile') as HTMLElement).querySelector('.dn') as Element) }
}
const memoryCard = () => screen.getByRole('heading', { level: 2, name: 'Memory' }).closest('.card') as HTMLElement
const memoryHint = () => memoryCard().querySelector('.hint:not(.hint--warn)') as HTMLElement
const captions = () => [...memoryCard().querySelectorAll('.segs__cap')].map((c) => c.textContent)
const card = (name: string) => screen.getByRole('heading', { level: 3, name }).closest('article') as HTMLElement
/** A config card's read-only figures: each field's label as written, and its value. */
const readOnly = (c: HTMLElement) => [...c.querySelectorAll('.rulerf__top')].map((t) => [
  t.querySelector('.label')?.firstChild?.textContent?.trim(), t.querySelector('.rulerf__v')?.textContent,
])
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

it('tiles CPU, GPU, Memory, System, Disk', () => {
  renderView(<MachineView />)
  expect(screen.getByRole('heading', { level: 1, name: 'Mira’s MacBook Pro' })).toBeInTheDocument()
  expect(document.querySelector('h1 .dim')).toHaveTextContent('MacBook Pro')
  expect(screen.getByText('Online').querySelector('.online')).not.toBeNull()
  expect(document.querySelectorAll('.sheet .tiles--5 .tile')).toHaveLength(5)
  expect(tile('CPU')).toEqual({ sub: 'Apple M3 Pro', value: '12', small: 'cores' })
  expect(tile('GPU')).toEqual({ sub: '18-core GPU', value: '27', small: 'GB' })
  expect(tile('Memory')).toEqual({ sub: 'unified', value: '36', small: 'GB' })
  expect(tile('System')).toEqual({ sub: 'macOS', value: '15.4', small: null })
  expect(tile('Disk')).toEqual({ sub: 'free', value: '412', small: 'GB' })
  cleanup()

  // An NVIDIA machine: VRAM, RAM.
  renderView(<MachineView />, { machine: { probe: probeOf(nvidia), snapshot: nvidia } })
  expect(document.querySelector('h1 .dim')).toBeNull()
  expect(tile('GPU')).toEqual({ sub: 'NVIDIA GeForce RTX 4090', value: '24', small: 'GB' })
  expect(tile('Memory')).toEqual({ sub: 'RAM', value: '64', small: 'GB' })
  expect(tile('System')).toEqual({ sub: 'Windows', value: '11', small: null })
  cleanup()

  // No GPU, and no network: Offline.
  renderView(<MachineView />, { machine: { probe: { ...probeOf(cpu16), networkId: null }, snapshot: { ...cpu16, networkId: null } } })
  expect(tile('GPU')).toEqual({ sub: null, value: 'None', small: null })
  expect(tile('System')).toEqual({ sub: 'Ubuntu', value: '24.04', small: null })
  expect(screen.getByText('Offline').querySelector('.online.online--off')).not.toBeNull()
  expect(screen.queryByText('Online')).not.toBeInTheDocument()
})

it.each([
  ['15.4', 'macOS', '15.4'],
  ['macOS 15.4', 'macOS', '15.4'],
  ['macOS 15.4 Sequoia', 'macOS Sequoia', '15.4'],
  ['Windows 11 Pro', 'Windows Pro', '11'],
  ['Linux (Ubuntu 24.04)', 'Linux Ubuntu', '24.04'],
  ['Arch Linux', 'macOS', 'Arch Linux'],   // no version: the whole label, under the OS's name
  ['macOS', 'macOS', 'macOS'],             // what the core sends when it has no version
])('System splits the core’s label %s into its words and its version', (osVersion, sub, value) => {
  renderView(<MachineView />, { machine: { probe: { ...sampleProbe, osVersion } } })
  expect(tile('System')).toEqual({ sub, value, small: null })
})

it('GPU q "The GPU can use up to 27 of the 36 GB unified memory."', () => {
  renderView(<MachineView />)
  expect(screen.getByRole('button', { name: 'About GPU' })).toHaveAccessibleDescription(
    'The GPU can use up to 27 of the 36 GB unified memory.',
  )
  cleanup()

  renderView(<MachineView />, { machine: { probe: probeOf(nvidia), snapshot: nvidia } })
  expect(screen.queryByRole('button', { name: 'About GPU' })).not.toBeInTheDocument()
})

it('netp shows Download, Upload, Latency, Run again', () => {
  renderView(<MachineView />)
  const netp = document.querySelector('.hero .netp.gl') as HTMLElement
  expect(reading('Download')).toEqual({ value: '480', small: 'Mbps' })
  expect(reading('Upload')).toEqual({ value: '42', small: 'Mbps' })
  expect(reading('Latency')).toEqual({ value: '18', small: 'ms' })
  expect(within(netp).getByRole('button', { name: 'Run again' })).toHaveClass('btn', 'btn--glass', 'btn--s')
  expect(within(netp).getByText(whenLabel(at.toDate()))).toHaveClass('hint')
  // The artboard's ruler is decoration with no figure behind it.
  expect(netp.querySelector('.ruler')).toBeNull()
})

it('netp keeps "Local network" when networkName is non-null', () => {
  renderView(<MachineView />)
  expect(netKey('Local network')?.nextElementSibling).toHaveTextContent('Home-5G')
  expect(screen.getByRole('button', { name: 'About the local network' })).toHaveAccessibleDescription(
    'Local-network looms are found on this network.',
  )
  cleanup()

  renderView(<MachineView />, { machine: { probe: { ...sampleProbe, networkName: null } } })
  expect(netKey('Local network')).toBeUndefined()
  expect(reading('Download').value).toBe('480')
})

it('Run again shows spinners, then the new values and announces', async () => {
  let finish: (s: SpeedResult) => void = () => {}
  mockCommands({ speed_test: () => new Promise<SpeedResult>((resolve) => { finish = resolve }) })
  const { user } = renderView(<MachineProvider uid={UID}><MachineView /></MachineProvider>)
  await screen.findByRole('heading', { level: 1, name: 'Mira’s MacBook Pro' })
  await waitFor(() => expect(reading('Download').value).toBe('480'))
  expect(screen.getByText(whenLabel(at.toDate()))).toHaveClass('hint')

  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(screen.getByRole('button', { name: 'Testing…' })).toBeDisabled()
  for (const label of ['Download', 'Upload', 'Latency']) expect(netKey(label)?.nextElementSibling?.querySelector('.spin')).not.toBeNull()
  expect(announce).not.toHaveBeenCalled()

  await act(async () => finish({ downMbps: 512, upMbps: 48, latencyMs: 15 }))
  await waitFor(() => expect(reading('Download').value).toBe('512'))
  expect(reading('Upload').value).toBe('48')
  expect(reading('Latency').value).toBe('15')
  expect(document.querySelector('.netp .spin')).toBeNull()
  const again = screen.getByRole('button', { name: 'Run again' })
  expect(again).toBeEnabled()
  await waitFor(() => expect(again).toHaveFocus())
  expect(announce).toHaveBeenCalledWith('Speed test done')
  expect(screen.getByText(/^Today, \d\d:\d\d$/)).toHaveClass('hint')
})

it('speed failure shows the warning and keeps old values', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  mockCommands({ speed_test: () => Promise.reject({ code: 'error', message: 'relay unreachable' }) })
  const { user } = renderView(<MachineProvider uid={UID}><MachineView /></MachineProvider>)
  await waitFor(() => expect(reading('Download').value).toBe('480'))

  await user.click(screen.getByRole('button', { name: 'Run again' }))
  const warning = await screen.findByText('Couldn’t reach the Shareloom server.')
  expect(warning).toHaveClass('hint', 'hint--warn')
  expect(warning.closest('.netp')).not.toBeNull()
  expect(reading('Download').value).toBe('480')
  expect(reading('Upload').value).toBe('42')
  expect(reading('Latency').value).toBe('18')
  expect(screen.getByText(whenLabel(at.toDate()))).toHaveClass('hint')
  const again = screen.getByRole('button', { name: 'Run again' })
  expect(again).toBeEnabled()
  await waitFor(() => expect(again).toHaveFocus())
  expect(announce).not.toHaveBeenCalledWith('Speed test done')
})

it('says Not tested and Run test before the first speed test', async () => {
  const runSpeedTest = vi.fn(async () => null)
  const { user } = renderView(<MachineView />, { machine: { speed: null, snapshot: { ...apple36, speed: null }, runSpeedTest } })
  expect(screen.getByText('Not tested')).toHaveClass('hint')
  expect(reading('Download').value).toBe('–')
  await user.click(screen.getByRole('button', { name: 'Run test' }))
  expect(runSpeedTest).toHaveBeenCalledOnce()
})

it('probe error offers Try again', async () => {
  const reprobe = vi.fn(async () => null)
  const { user } = renderView(<MachineView />, { machine: { probe: null, snapshot: null, probeError: 'probe failed', reprobe } })
  expect(screen.getByRole('heading', { level: 1, name: 'This machine' })).toBeInTheDocument()
  expect(screen.getByText('Couldn’t read this machine.')).toHaveClass('hint', 'hint--warn')
  // With nothing else on the sheet this sits in the part left clear over the hero, so it brings its own ground.
  expect(screen.getByText('Couldn’t read this machine.').closest('.card')).not.toBeNull()
  expect(document.querySelector('.deck')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Try again' }))
  expect(reprobe).toHaveBeenCalledOnce()
})

it('Memory card "23.3/27 GB", a segment per running loom, Free', () => {
  const mine = [
    my(lanPublic, { member: given(9) }),
    my(splitPublic, { model: undefined, member: given(7) }),
    my(internetPublic, { member: given(7.3) }),
  ]
  renderView(<MachineView />, { looms: { mine } })
  const c = memoryCard()
  expect(c.closest('.sheet')).not.toBeNull()
  expect(c.querySelector('.chead .dn--s')).toHaveTextContent(/^23\.3\/27 GB$/)
  expect(screen.getByRole('img', { name: '23.3 of 27 GB given: Kreuzberg Flatshare 9 GB, Night Owls Inference 7 GB, Translators’ Guild 7.3 GB' })).toBeInTheDocument()
  expect(captions()).toEqual(['Kreuzberg Flatshare9 GB', 'Night Owls Inference7 GB', 'Translators’ Guild7.3 GB', 'Free3.7 GB'])
  const segments = [...c.querySelectorAll('.segs__i')]
  expect(segments[0]).toHaveClass(`t${threadOf(lanPublic.modelId)}`)
  expect(segments[2]).toHaveClass(`t${threadOf(internetPublic.modelId)}`)
  expect(segments[3]).toHaveClass('segs__i--free')
  expect(within(c).getByRole('button', { name: 'About memory' })).toHaveAccessibleDescription('What each running loom may use. Paused looms give theirs back.')
  expect(within(c).getByRole('button', { name: 'About usable memory' })).toHaveAccessibleDescription(
    'Up to 80% of RAM. Macs stop at what the GPU can use. Machines with their own GPU give its memory in full, or 80% of RAM on the CPU.',
  )
  expect(c.querySelector('.hint--warn')).toBeNull()
})

it('hint "While running · paused: …", "36 GB installed: 80% would be 28.8 GB, this Mac’s GPU can use 27 GB"', () => {
  const INSTALLED = '36 GB installed: 80% would be 28.8 GB, this Mac’s GPU can use 27 GB'
  const running = my(internetPublic, { member: given(9) })
  const paused = (loom: Loom) => my(loom, { member: given(12), config: config({ paused: true }) })
  renderView(<MachineView />, { looms: { mine: [running, paused(lanPublic)] } })
  expect(memoryHint().textContent).toBe(`While running · paused: Kreuzberg Flatshare · ${INSTALLED}`)
  expect(captions()).toEqual(['Translators’ Guild9 GB', 'Free18 GB'])
  cleanup()

  renderView(<MachineView />, { looms: { mine: [running, paused(lanPublic), paused(privateLoom)] } })
  expect(memoryHint().textContent).toBe(`While running · paused: Kreuzberg Flatshare, Saturday Robotics Club · ${INSTALLED}`)
  cleanup()

  renderView(<MachineView />, { looms: { mine: [running] } })
  expect(memoryHint().textContent).toBe(`While running · ${INSTALLED}`)
  cleanup()

  // The artboard's 16 GB Mac, where the GPU is the limit.
  renderView(<MachineView />, { machine: { probe: { ...sampleProbe, ramGB: 16, vramGB: 11.8, usableModelMemoryGB: 11.8 } } })
  expect(memoryHint().textContent).toBe('While running · 16 GB installed: 80% would be 12.8 GB, this Mac’s GPU can use 11.8 GB')
})

it('over: "Over by 4 GB. Pause one. {name} waits until then."', () => {
  const waiting = (l: Loom, gb: number) => my(l, {
    member: given(gb),
    runtime: { loomId: l.id, state: 'paused', load: 0, layers: null, isHead: false, error: WAITS_FOR_ROOM, usage: { day: '2026-10-31', requestsServed: 0, tokensServed: 0, requestsMade: 0 } },
  })
  const fit = [my(lanPublic, { member: given(9) }), my(splitPublic, { model: undefined, member: given(13.6) })]
  renderView(<MachineView />, { looms: { mine: [...fit, waiting(internetPublic, 8.4)] } })
  expect(memoryCard().querySelector('.chead .dn--s')).toHaveTextContent(/^31\/27 GB$/)
  expect(screen.getByText('Over by 4 GB. Pause one. Translators’ Guild waits until then.')).toHaveClass('hint', 'hint--warn', 'mem-note')
  // What waits still has its segment: the amounts are what's over.
  expect(captions()).toEqual(['Kreuzberg Flatshare9 GB', 'Night Owls Inference13.6 GB', 'Translators’ Guild8.4 GB'])
  expect(memoryCard().querySelector('.segs__i--free')).toBeNull()
  cleanup()

  // Two wait.
  renderView(<MachineView />, { looms: { mine: [fit[0], waiting(internetPublic, 16), waiting(privateLoom, 6)] } })
  expect(screen.getByText('Over by 4 GB. Pause one. Translators’ Guild and Saturday Robotics Club wait until then.')).toHaveClass('hint--warn')
  cleanup()

  // Before the core's status says which one waits.
  renderView(<MachineView />, { looms: { mine: [...fit, my(internetPublic, { member: given(8.4) })] } })
  expect(screen.getByText('Over by 4 GB. Pause one.')).toHaveClass('hint--warn')
  cleanup()

  // A loom paused by hand is never the one that waits, whatever the core last said.
  renderView(<MachineView />, { looms: { mine: [...fit, { ...waiting(internetPublic, 8.4), config: config({ paused: true }) }] } })
  expect(memoryCard().querySelector('.hint--warn')).toBeNull()
  expect(memoryHint()).toHaveTextContent('paused: Translators’ Guild')
})

it('no GPU: "16 GB installed. Looms can take up to 80%."', () => {
  const LINE = 'While running · 16 GB installed. Looms can take up to 80%.'
  renderView(<MachineView />, { machine: { probe: probeOf(cpu16), snapshot: cpu16 } })
  expect(memoryHint().textContent).toBe(LINE)
  cleanup()

  // The same line on a Mac whose limit is the 80% figure.
  renderView(<MachineView />, { machine: { probe: { ...sampleProbe, ramGB: 16, vramGB: 13, usableModelMemoryGB: 12.8 } } })
  expect(memoryHint().textContent).toBe(LINE)
  cleanup()

  // A PC with its own GPU gets no installed sentence: no artboard draws one.
  renderView(<MachineView />, { machine: { probe: probeOf(nvidia), snapshot: nvidia } })
  expect(memoryHint().textContent).toBe('While running')
})

it('a loom held on my other machine or closed takes nothing here', () => {
  const mine = [
    my(internetPublic, { member: given(9) }),
    my(lanPublic, { member: given(12, { machineId: 'm-other' }) }),
    my(splitPublic, { model: undefined, member: given(3, { machineId: 'm-other' }), config: config({ paused: true }) }),
    my({ ...privateLoom, status: 'closed' }, { member: given(5) }),
    my({ ...privateLoom, id: 'LM-R8WD-5KTQ', name: 'Closed And Paused', status: 'closed' }, { member: given(5), config: config({ paused: true }) }),
  ]
  renderView(<MachineView />, { looms: { mine } })
  expect(memoryCard().querySelector('.chead .dn--s')).toHaveTextContent(/^9\/27 GB$/)
  expect(captions()).toEqual(['Translators’ Guild9 GB', 'Free18 GB'])
  expect(memoryHint().textContent).not.toContain('paused')
  // Free agrees with the figure the rest of the app shows.
  expect(freeGB(sampleProbe.usableModelMemoryGB, usedHereGB(mine, sampleIdentity.machineId))).toBe(18)
})

it('a member doc from before amounts counts its config; with neither, a loom keeps its name and no figure', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(internetPublic, { member: given(undefined), config: config({ memoryGB: 9.6 }) }),
    my(lanPublic, { member: given(undefined), config: null }),
  ] } })
  expect(memoryCard().querySelector('.chead .dn--s')).toHaveTextContent(/^9\.6\/27 GB$/)
  expect(captions()).toEqual(['Translators’ Guild9.6 GB', 'Kreuzberg Flatshare', 'Free17.4 GB'])
  expect(screen.getByRole('img', { name: '9.6 of 27 GB given: Translators’ Guild 9.6 GB, Kreuzberg Flatshare' })).toBeInTheDocument()
})

it('a loom with no member snapshot takes nothing here, with or without an identity', () => {
  const mine = [my(internetPublic, { member: null, config: config({ memoryGB: 9 }) })]
  renderView(<MachineView />, { looms: { mine } })
  expect(captions()).toEqual(['Free27 GB'])
  cleanup()

  // `undefined === undefined`: no identity yet mustn't make a loom with no member doc read as held here.
  vi.mocked(useSession).mockReturnValue({ user: { uid: UID } as User, displayName: 'Mira Lindqvist', identity: null })
  renderView(<MachineView />, { looms: { mine } })
  expect(captions()).toEqual(['Free27 GB'])
  expect(screen.getByRole('img', { name: '0 of 27 GB given' })).toBeInTheDocument()
})

it('the deck holds the model configuration and the files, under the sheet', () => {
  renderView(<MachineView />, { looms: { mine: [my(lanPublic)] } })
  const deck = document.querySelector('.deck') as HTMLElement
  expect(deck.previousElementSibling).toHaveClass('sheet')
  expect(deck.querySelector('img.deck__art')).toHaveAttribute('alt', '')
  expect(within(deck).getByRole('heading', { level: 2, name: 'Model configuration' }).closest('.sec-head')).toHaveClass('sec-head--on')
  expect(within(deck).getByText('per loom')).toHaveClass('hint')
  expect(within(deck).getByRole('heading', { level: 3, name: 'Kreuzberg Flatshare' })).toBeInTheDocument()
  expect(within(deck).getByRole('heading', { level: 2, name: 'Downloaded models' })).toBeInTheDocument()
})

it('files table keeps Delete', () => {
  renderView(<MachineView />, { looms: { diskUsage: [{ modelId: SMALL.id, bytes: 5e9, complete: true }] } })
  const deck = document.querySelector('.deck') as HTMLElement
  expect(within(deck).getByRole('table')).toHaveClass('tbl', 'tbl--glass')
  expect(within(deck).getByRole('button', { name: 'Delete Qwen3 8B' })).toBeEnabled()
})

it('machine has no sliders', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(9) }),
    my(splitPublic, { member: given(7) }),
    my(internetPublic, { member: given(7.3) }),
    my(privateLoom, { member: null, config: null }),
  ] } })
  const deck = document.querySelector('.deck') as HTMLElement
  expect(deck.querySelectorAll('.cfg')).toHaveLength(4)
  expect(deck.querySelector('input[type="range"]')).toBeNull()
  expect(within(deck).queryByRole('slider')).not.toBeInTheDocument()
})

it('the card is glass in its loom’s thread, with the head of the artboard', () => {
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(9) })] } })
  const c = card('Kreuzberg Flatshare')
  expect(c).toHaveClass('cfg', 'gl', 'gl--deep', `t${threadOf(lanPublic.modelId)}`)
  expect(within(c).getByText('Qwen3 32B')).toHaveClass('mchip', 'mchip--dark')
  expect(within(c).getByText('Local')).toHaveClass('tag', 'tag--dark')
})

it('"Memory given" and "GPU given", or "CPU given" with no GPU', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(9, { computePct: 60 }), config: config({ memoryGB: 12, gpuCapPct: 40 }) }),
    my(internetPublic, { member: given(7.3, { computePct: 70, machine: PC16 }) }),
    // A member doc from before amounts reads its config; with neither, no figure.
    my(privateLoom, { member: given(undefined, { computePct: undefined }), config: config({ memoryGB: 8, gpuCapPct: 55 }) }),
    my(splitPublic, { member: null, config: null }),
  ] } })
  expect(readOnly(card('Kreuzberg Flatshare'))).toEqual([['Memory given', '9 GB'], ['GPU given', '60%']])
  expect(readOnly(card('Translators’ Guild'))).toEqual([['Memory given', '7.3 GB'], ['CPU given', '70%']])
  expect(readOnly(card('Saturday Robotics Club'))).toEqual([['Memory given', '8 GB'], ['GPU given', '55%']])
  expect(readOnly(card('Night Owls Inference'))).toEqual([['Memory given', '–'], ['GPU given', '–']])
})

it('q reads "Set when you joined. To change it, leave the loom and ask to join again."', () => {
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(9) })] } })
  const c = card('Kreuzberg Flatshare')
  const q = 'Set when you joined. To change it, leave the loom and ask to join again.'
  expect(within(c).getByRole('button', { name: 'About the memory you gave' })).toHaveAccessibleDescription(q)
  expect(within(c).getByRole('button', { name: 'About the GPU you gave' })).toHaveAccessibleDescription(q)
})

it('owner q "Set when you created this loom. It can’t change."', () => {
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { role: 'owner', member: given(9, { role: 'owner', machine: PC16 }) })] } })
  const c = card('Kreuzberg Flatshare')
  const q = 'Set when you created this loom. It can’t change.'
  expect(within(c).getByRole('button', { name: 'About the memory you gave' })).toHaveAccessibleDescription(q)
  expect(within(c).getByRole('button', { name: 'About the CPU you gave' })).toHaveAccessibleDescription(q)
})

it('"Holds 8.7 GB of the model now." when layers are placed', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(9), runtime: runtimeOf(lanPublic, { layers: [0, 15] }) }),
    my({ ...lanPublic, id: 'LM-7K3Q-92XD', name: 'Not Placed Yet' }, { member: given(9), runtime: runtimeOf(lanPublic, { state: 'loading' }) }),
    my({ ...lanPublic, id: 'LM-R8WD-5KTX', name: 'Not Running Yet' }, { member: given(9) }),
  ] } })
  const c = card('Kreuzberg Flatshare')
  expect(within(c).getByText('Holds 8.7 GB of the model now.')).toHaveClass('hint')
  expect(within(c).getByText('layers 0–15 of 64')).toHaveClass('hint', 'num')
  for (const name of ['Not Placed Yet', 'Not Running Yet']) {
    expect(within(card(name)).queryByText(/^Holds /)).not.toBeInTheDocument()
    expect(within(card(name)).queryByText(/^layers /)).not.toBeInTheDocument()
  }
})

it('pause save keeps approved memory', () => {
  vi.useFakeTimers()
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(9, { computePct: 60 }), config: config({ memoryGB: 12, gpuCapPct: 40 }) }),
  ] } })
  const c = card('Kreuzberg Flatshare')
  const pause = within(c).getByRole('switch', { name: 'Pause in this loom' })
  expect(pause).not.toBeChecked()
  expect(within(c).getByRole('button', { name: 'About pausing' })).toHaveAccessibleDescription('Paused looms free their memory.')

  fireEvent.click(pause)
  expect(pause).toBeChecked()
  expect(within(c).getByText('Paused', { selector: '.pill' })).toHaveClass('pill--paused')
  act(() => vi.advanceTimersByTime(399))
  expect(saveConfig).not.toHaveBeenCalled()
  act(() => vi.advanceTimersByTime(1))
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 9, gpuCapPct: 60, runWhen: 'always', paused: true,
  })
})

it('a member with no config yet saves the approved amounts', () => {
  vi.useFakeTimers()
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(9, { computePct: 60 }), config: null })] } })
  fireEvent.click(within(card('Kreuzberg Flatshare')).getByRole('switch', { name: 'Pause in this loom' }))
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 9, gpuCapPct: 60, runWhen: 'always', paused: true,
  })
})

it('a member doc from before amounts saves its config’s amounts', () => {
  vi.useFakeTimers()
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(undefined, { computePct: undefined }), config: config({ memoryGB: 12, gpuCapPct: 40, runWhen: 'idle' }) }),
  ] } })
  fireEvent.click(within(card('Kreuzberg Flatshare')).getByRole('switch', { name: 'Pause in this loom' }))
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 12, gpuCapPct: 40, runWhen: 'idle', paused: true,
  })
})

it('a stamp that lands after a change is what the next save sends', () => {
  vi.useFakeTimers()
  const legacy = my(lanPublic, { member: given(undefined, { computePct: undefined }), config: config({ memoryGB: 12, gpuCapPct: 40 }) })
  const { rerender } = renderView(<ConfigCard entry={legacy} />)
  fireEvent.click(screen.getByRole('switch', { name: 'Pause in this loom' }))
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenLastCalledWith(UID, sampleIdentity.machineId, lanPublic.id, { memoryGB: 12, gpuCapPct: 40, runWhen: 'always', paused: true })

  rerender(<ConfigCard entry={{ ...legacy, member: given(11, { computePct: 45 }) }} />)
  expect(readOnly(screen.getByRole('article'))).toEqual([['Memory given', '11 GB'], ['GPU given', '45%']])
  fireEvent.click(screen.getByRole('button', { name: 'Only when idle' }))
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenLastCalledWith(UID, sampleIdentity.machineId, lanPublic.id, { memoryGB: 11, gpuCapPct: 45, runWhen: 'idle', paused: true })
})

it('pause save failure shows its error', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(saveConfig).mockRejectedValueOnce(new Error('offline'))
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(9) })] } })
  const c = card('Kreuzberg Flatshare')
  const pause = within(c).getByRole('switch', { name: 'Pause in this loom' })
  fireEvent.click(pause)
  act(() => vi.advanceTimersByTime(400))
  await flush()
  expect(within(c).getByText('Couldn’t save. Try again.')).toHaveClass('hint', 'hint--warn')
  expect(announce).toHaveBeenCalledWith('Couldn’t save. Try again.')
  expect(pause).toBeChecked()

  // The next change clears it.
  fireEvent.click(pause)
  expect(within(c).queryByText('Couldn’t save. Try again.')).not.toBeInTheDocument()
})

it('a save still waiting runs at once when the card unmounts', () => {
  vi.useFakeTimers()
  const { unmount } = renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(9) })] } })
  fireEvent.click(within(card('Kreuzberg Flatshare')).getByRole('switch', { name: 'Pause in this loom' }))
  expect(saveConfig).not.toHaveBeenCalled()
  unmount()
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 9, gpuCapPct: 80, runWhen: 'always', paused: true,
  })
})

it('When to run still saves', () => {
  vi.useFakeTimers()
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(9) })] } })
  const c = card('Kreuzberg Flatshare')
  const when = within(c).getByRole('group', { name: 'When to run' })
  expect(when).toHaveClass('seg', 'seg--dark', 'seg--s')
  expect(within(when).getAllByRole('button').map((b) => b.textContent)).toEqual(['Always', 'Only when plugged in', 'Only when idle'])
  expect(within(c).getByText('Whenever this machine is on.')).toHaveClass('hint')

  fireEvent.click(within(when).getByRole('button', { name: 'Only when plugged in' }))
  expect(within(when).getByRole('button', { name: 'Only when plugged in' })).toHaveAttribute('aria-pressed', 'true')
  expect(within(c).getByText('Pauses on battery.')).toHaveClass('hint')
  expect(saveConfig).not.toHaveBeenCalled()
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenCalledExactlyOnceWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 9, gpuCapPct: 80, runWhen: 'plugged-in', paused: false,
  })

  fireEvent.click(within(when).getByRole('button', { name: 'Only when idle' }))
  expect(within(c).getByText('After 5 minutes without input.')).toHaveClass('hint')
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).toHaveBeenLastCalledWith(UID, sampleIdentity.machineId, lanPublic.id, {
    memoryGB: 9, gpuCapPct: 80, runWhen: 'idle', paused: false,
  })
})

it('waits-for-room shows "This loom waits until you pause one"', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(internetPublic, { member: given(7.3), runtime: runtimeOf(internetPublic, { state: 'paused', error: WAITS_FOR_ROOM }) }),
    my(lanPublic, { member: given(9), runtime: runtimeOf(lanPublic, { layers: [0, 15] }) }),
  ] } })
  const c = card('Translators’ Guild')
  expect(within(c).getByText('Waiting', { selector: '.pill' })).toHaveClass('pill--waiting')
  expect(within(c).getByText('This loom waits until you pause one')).toHaveClass('hint')
  // A status that isn't waiting keeps its sub line off the card: the head already says it.
  expect(within(card('Kreuzberg Flatshare')).getByText('Serving', { selector: '.pill' })).toBeInTheDocument()
  expect(within(card('Kreuzberg Flatshare')).getAllByText(/layers 0–15 of 64/)).toHaveLength(1)
})

it('"On the CPU" tag when gpuModel is null', () => {
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(9, { machine: PC16 }) })] } })
  const c = card('Kreuzberg Flatshare')
  const tag = within(c).getByText('On the CPU')
  expect(tag).toHaveClass('tag', 'tag--dark')
  expect(c.querySelector('.cfg__head')).toContainElement(tag)
})

it('no "On the CPU" where an accelerator exists', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(9) }),
    my(internetPublic, { member: null }),
  ] } })
  expect(screen.queryByText('On the CPU')).not.toBeInTheDocument()
})

it('no GPU above 60%: "Above 9.6 GB this machine may feel slow."', () => {
  const LINE = 'Above 9.6 GB this machine may feel slow.'
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: given(10.6, { machine: PC16 }) })] } })
  expect(within(card('Kreuzberg Flatshare')).getByText(LINE)).toHaveClass('hint', 'hint--warn')
  cleanup()

  // At the line, and with a GPU whatever the share, no warning.
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(9.6, { machine: PC16 }) }),
    my(internetPublic, { member: given(27, { machine: { ...PC16, gpuModel: 'RTX 4090' } }) }),
  ] } })
  expect(screen.queryByText(/may feel slow/)).not.toBeInTheDocument()
})

it('Copies: "A full copy always takes X GB."', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(internetPublic, { member: given(7.3) }),
    my(lanPublic, { member: given(9) }),
  ] } })
  const copies = card('Translators’ Guild')
  expect(within(copies).getByText('A full copy always takes 7.3 GB.')).toHaveClass('hint')
  expect(within(copies).getByText('Full copy')).toHaveClass('hint', 'num')
  expect(within(card('Kreuzberg Flatshare')).queryByText(/A full copy/)).not.toBeInTheDocument()
  expect(within(card('Kreuzberg Flatshare')).queryByText('Full copy')).not.toBeInTheDocument()
})

it('no "Suggested", no "Layers follow"', () => {
  renderView(<MachineView />, { looms: { mine: [
    my(lanPublic, { member: given(9), runtime: runtimeOf(lanPublic, { layers: [0, 15] }) }),
    my(splitPublic, { member: given(7) }),
  ] } })
  expect(screen.queryByText(/Suggested/)).not.toBeInTheDocument()
  expect(screen.queryByText(/Layers follow/)).not.toBeInTheDocument()
  expect(screen.queryByText(/to give/)).not.toBeInTheDocument()
})

it('When and Pause stay disabled while neither the member nor a config has an amount', () => {
  vi.useFakeTimers()
  renderView(<MachineView />, { looms: { mine: [my(lanPublic, { member: null, config: null })] } })
  const c = card('Kreuzberg Flatshare')
  for (const b of within(within(c).getByRole('group', { name: 'When to run' })).getAllByRole('button')) expect(b).toBeDisabled()
  const pause = within(c).getByRole('switch', { name: 'Pause in this loom' })
  expect(pause).toBeDisabled()
  fireEvent.click(pause)
  act(() => vi.advanceTimersByTime(400))
  expect(saveConfig).not.toHaveBeenCalled()
})

it('a loom whose model is not in the catalogue has every config control disabled', () => {
  const newer: Loom = { ...lanPublic, id: 'LM-7K3Q-92XD', name: 'Newer Model', modelId: 'model-from-a-newer-app' }
  renderView(<MachineView />, { looms: { mine: [my(newer, { model: undefined, member: given(9) })] } })
  const c = card('Newer Model')
  expect(within(c).queryByRole('slider')).not.toBeInTheDocument()
  for (const b of within(within(c).getByRole('group', { name: 'When to run' })).getAllByRole('button')) expect(b).toBeDisabled()
  expect(within(c).getByRole('switch', { name: 'Pause in this loom' })).toBeDisabled()
})

it('shows Downloaded models with the probe’s free disk', () => {
  renderView(<MachineView />)
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toBeInTheDocument()
  expect(screen.getByRole('table').querySelector('tfoot tr')).toHaveTextContent('412 GB free')
})
