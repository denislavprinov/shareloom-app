import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { createLoom, type NewLoom } from '../../data/looms'
import type { Layout, Minimums } from '../../data/types'
import type { SpeedResult } from '../../ipc/commands'
import { clearMocks, mockCommands, sampleIdentity, sampleSpeed } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { apple36, cpu16 } from '../common/fixtures'
import { MachineProvider } from '../common/MachineContext'
import { renderView } from '../common/test-utils'
import { capacity } from './Capacity'
import { Create } from './Create'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.0' }))
vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/looms', () => ({ createLoom: vi.fn() }))
vi.mock('../../data/machines', () => ({ getMachine: vi.fn(async () => null), saveMachine: vi.fn(async () => {}) }))

const UID = 'u-mira'
const NEW_ID = 'LM-T4GN-8RVA'
const HERE = { modelId: 'qwen3-8b-q4km', bytes: 5_027_783_488, complete: true }   // 4.68 in GiB
const DEFAULT_MINIMUMS: Minimums = {
  cpuCores: 4, gpu: 'none', vramGB: null, ramGB: 16, os: ['macos', 'windows', 'linux'], downMbps: 50, upMbps: 10, latencyMs: 150,
}

const draft = (network: NewLoom['network'], minimums: Partial<Minimums>, cap = 8, layout: Layout = 'copies') =>
  ({ network, layout, cap, minimums: { ...DEFAULT_MINIMUMS, ...minimums } })
const model = (memoryGB: number) => ({ name: 'Test model', memoryGB })

const nameInput = () => screen.getByRole('textbox', { name: 'Name' })
const createButton = () => screen.getByRole('button', { name: 'Create loom' })
const message = () => screen.getByRole('alert')
const preview = () => screen.getByRole('complementary', { name: 'Preview' })
const pick = (group: string, option: string) => within(screen.getByRole('group', { name: group })).getByRole('button', { name: option })
const lastCreate = () => vi.mocked(createLoom).mock.lastCall as [NewLoom, Parameters<typeof createLoom>[1]]

beforeEach(() => {
  vi.mocked(useSession).mockReturnValue({ user: { uid: UID } as User, displayName: 'Mira Lindqvist', identity: sampleIdentity })
  vi.mocked(createLoom).mockResolvedValue(NEW_ID)
  mockCommands()
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.clearAllMocks()
})

describe('capacity', () => {
  it('capacity internet: RAM 40 for a 27 GB model is short and offers "Set minimum to 45 GB"', () => {
    expect(capacity(draft('internet', { ramGB: 40 }), model(27))).toEqual({
      ok: false, per: 24, title: 'Members can’t hold Test model', legend: ['Needs ~27 GB each', 'Minimum counts 24 GB'], fix: 45, hint: '',
    })
    // 12 GB needs RAM 20, not 21 (12 / 0.6 is 20.000000000000004).
    expect(capacity(draft('internet', { ramGB: 20 }), model(12)).ok).toBe(true)
    expect(capacity(draft('internet', { ramGB: 19 }), model(12)).fix).toBe(20)
  })

  it('capacity internet: VRAM minimum 27 holds a 27 GB model', () => {
    expect(capacity(draft('internet', { gpu: 'vram', vramGB: 27 }), model(27))).toEqual({
      ok: true, per: 27, title: 'Every member holds Test model', legend: ['Needs ~27 GB each', 'Minimum counts 27 GB'],
      fix: null, hint: 'A full copy on every machine',
    })
    const short = capacity(draft('internet', { gpu: 'vram', vramGB: 26 }), model(26.5))
    expect([short.ok, short.fix]).toEqual([false, 27])
  })

  it('capacity internet: a 700 GB model says "Use Split"', () => {
    for (const min of [{ ramGB: 1024 }, { gpu: 'vram' as const, vramGB: 192 }]) {
      const c = capacity(draft('internet', min), model(700))
      expect([c.ok, c.fix, c.hint]).toEqual([false, null, 'Needs more than one machine. Use Split.'])
    }
    // The largest fixable RAM floor: 614 GB needs 1024.
    expect(capacity(draft('internet', { ramGB: 16 }), model(614)).fix).toBe(1024)
  })

  it('capacity lan: cap 10 × 9.6 holds 27 GB and starts at 3 members', () => {
    expect(capacity(draft('lan', {}, 10), model(27))).toEqual({
      ok: true, per: 9.6, title: 'Holds Test model', legend: ['Needs ~27 GB', '10 × 9.6 = 96 GB'], fix: null, hint: 'Starts at 3 members',
    })
    // 3 × 9.6 is 28.799999999999997 in doubles.
    expect(capacity(draft('lan', {}, 3), model(27)).legend[1]).toBe('3 × 9.6 = 28.8 GB')
    const short = capacity(draft('lan', {}, 2), model(27))
    expect([short.ok, short.title, short.legend[1], short.hint]).toEqual([false, 'Can’t hold Test model', '2 × 9.6 = 19.2 GB', 'Raise the cap to 3 or the minimums'])
    expect(capacity(draft('lan', { ramGB: 2 }, 64), model(700)).hint).toBe('Raise the memory minimums')
    expect(capacity(draft('lan', { gpu: 'vram', vramGB: 24 }, 2), model(9)).hint).toBe('Starts at 1 member')
  })

  it('capacity split: the lan rule, from 1 member when one holds it', () => {
    expect(capacity(draft('internet', {}, 10, 'split'), model(27))).toEqual({
      ok: true, per: 9.6, title: 'Holds Test model', legend: ['Needs ~27 GB', '10 × 9.6 = 96 GB'], fix: null, hint: 'Starts at 3 members',
    })
    expect(capacity(draft('internet', {}, 10, 'split'), model(7.3)).hint).toBe('Starts at 1 member')
    expect(capacity(draft('lan', {}, 10, 'split'), model(7.3)).hint).toBe('Starts at 1 member')   // lan unchanged
  })
})

it('Set minimum fixes the RAM input and announces', async () => {
  const { user } = renderView(<Create />)
  await user.click(screen.getByRole('radio', { name: /Qwen3 32B/ }))
  expect(screen.getByText('Members can’t hold Qwen3 32B')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Set minimum to 64 GB' }))
  const ram = screen.getByRole('spinbutton', { name: 'RAM' })
  expect(ram).toHaveValue(64)
  expect(ram).toHaveFocus()
  expect(announce).toHaveBeenCalledWith('Minimum set to 64 GB')
  expect(screen.getByText('Every member holds Qwen3 32B')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Set minimum/ })).toBeNull()
})

it('preview card follows the draft and the label follows mode and visibility', async () => {
  const { user } = renderView(<Create />)
  const card = within(preview())
  expect(card.getByText('Preview in Discover')).toBeInTheDocument()
  expect(card.getByText('Name your loom')).toBeInTheDocument()
  expect(card.getByText('Mira Lindqvist')).toBeInTheDocument()
  expect(card.getByText('1 / 8')).toBeInTheDocument()

  await user.type(nameInput(), '  Night Owls ')
  await user.type(screen.getByRole('textbox', { name: 'One-line description' }), 'Late drafts.')
  expect(card.getByRole('heading', { level: 3, name: 'Night Owls' })).toBeInTheDocument()
  expect(card.getByText('Late drafts.')).toBeInTheDocument()
  expect(card.getByText('Internet')).toBeInTheDocument()

  await user.click(pick('Network', 'Local network'))
  expect(card.getByText('Preview, on this network')).toBeInTheDocument()
  expect(card.getByText('Local')).toBeInTheDocument()
  expect(screen.getByText('Same network only.')).toBeInTheDocument()
  expect(card.getByText('Holds Qwen3 8B')).toBeInTheDocument()

  await user.click(pick('Visibility', 'Private'))
  expect(card.getByText('Preview, as seen with the ID')).toBeInTheDocument()
  await user.click(pick('Network', 'Internet'))
  expect(card.getByText('Preview, as seen with the ID')).toBeInTheDocument()
  await user.click(pick('Visibility', 'Public'))
  expect(card.getByText('Preview in Discover')).toBeInTheDocument()
})

it('validates name, OS and the internet floor before anything else', async () => {
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  const { user } = renderView(<Create />, { machine: { runSpeedTest } })
  await user.click(createButton())
  expect(message()).toHaveTextContent('Name the loom.')
  expect(nameInput()).toHaveFocus()
  expect(nameInput()).toHaveAttribute('aria-invalid', 'true')

  await user.type(nameInput(), ' ab ')
  await user.click(createButton())
  expect(message()).toHaveTextContent('Use 3 to 40 characters.')
  expect(nameInput()).toHaveFocus()

  // Three code points pass the lower bound, though the emoji takes two UTF-16 units.
  await user.clear(nameInput())
  await user.type(nameInput(), 'ab😀')
  await user.click(screen.getByRole('checkbox', { name: 'macOS' }))
  await user.click(screen.getByRole('checkbox', { name: 'Windows' }))
  await user.click(screen.getByRole('checkbox', { name: 'Linux' }))
  await user.click(createButton())
  expect(message()).toHaveTextContent('Pick at least one operating system.')
  expect(screen.getByRole('checkbox', { name: 'macOS' })).toHaveFocus()

  await user.click(screen.getByRole('checkbox', { name: 'Linux' }))
  await user.click(screen.getByRole('radio', { name: /Qwen3 32B/ }))
  await user.click(createButton())
  expect(message()).toHaveTextContent('Set the minimum memory to 64 GB or more.')

  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(createLoom).not.toHaveBeenCalled()
})

it('Split is offered under Internet only, skips the floor and is sent', async () => {
  const { user } = renderView(<Create />, { machine: { runSpeedTest: vi.fn(async () => sampleSpeed) } })
  expect(screen.getByRole('group', { name: 'Layout' })).toBeInTheDocument()
  expect(screen.getByText('A full copy on every machine.')).toBeInTheDocument()   // LAYOUT_HINT.copies
  expect(screen.getByRole('button', { name: 'About models' }))
    .toHaveAccessibleDescription('Memory the model needs. Copies: on each member. Split and Local: across the loom.')
  expect(screen.getByRole('button', { name: 'About Internet mode' }))
    .toHaveAccessibleDescription('Machines join from anywhere. Layout sets how they hold the model.')
  await user.type(nameInput(), 'Night Owls')
  await user.click(pick('Layout', 'Split'))
  expect(screen.getByText('Split across machines when one can’t hold it. Slower then: every token crosses the internet.')).toBeInTheDocument()   // LAYOUT_HINT.split (the mock's text)
  await user.click(screen.getByRole('radio', { name: /Qwen3 32B/ }))        // 38 GB: above any 16 GB RAM floor
  // The preview counts the split like lan: 8 × 9.6 GB hold 38 GB, from 4 members.
  expect(within(preview()).getByText('Holds Qwen3 32B')).toBeInTheDocument()
  expect(within(preview()).getByText('Starts at 4 members')).toBeInTheDocument()
  await user.click(createButton())
  // The submit went through (a floor stop would keep the form and its alert): the created panel replaces the form.
  expect(await screen.findByRole('heading', { level: 2, name: 'Night Owls is ready' })).toBeInTheDocument()
  expect(createLoom).toHaveBeenCalledOnce()
  expect(lastCreate()[0]).toMatchObject({ network: 'internet', layout: 'split' })
  expect(screen.getByText('Qwen3 32B starts at about 38 GB across members.')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Create another' }))
  await user.click(pick('Network', 'Local network'))
  expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull()
})

it('blocks create when this machine is below the minimums', async () => {
  const { user } = renderView(<Create />, { machine: { snapshot: cpu16, speed: cpu16.speed } })
  await user.type(nameInput(), 'Night Owls')
  const ram = screen.getByRole('spinbutton', { name: 'RAM' })
  await user.clear(ram)
  await user.type(ram, '32')
  await user.click(createButton())
  expect(message()).toHaveTextContent(/^This machine is below these minimums: RAM\.$/)
  expect(createLoom).not.toHaveBeenCalled()

  await user.clear(screen.getByRole('spinbutton', { name: 'CPU' }))
  await user.type(screen.getByRole('spinbutton', { name: 'CPU' }), '12')
  await user.click(createButton())
  expect(message()).toHaveTextContent(/^This machine is below these minimums: CPU, RAM\.$/)
  expect(createLoom).not.toHaveBeenCalled()
})

it('creates on a model already here with almost no free disk', async () => {
  const { user } = renderView(<Create />, { machine: { snapshot: { ...apple36, freeDiskGB: 0.1 } }, looms: { diskUsage: [HERE] } })
  const option = screen.getByRole('radio', { name: /Qwen3 8B/ })
  expect(option.closest('label')).toHaveTextContent('Qwen3 · 5 GB · On this machine')
  await user.click(option)
  await user.type(nameInput(), 'Night Owls')
  await user.click(createButton())
  expect(createLoom).toHaveBeenCalledOnce()
})

it('a partial download is not On this machine', () => {
  renderView(<Create />, { looms: { diskUsage: [{ ...HERE, complete: false }] } })
  expect(screen.getByRole('radio', { name: /Qwen3 8B/ }).closest('label')).not.toHaveTextContent('On this machine')
})

it('relay down: no false "below" message', async () => {
  const core = mockCommands({ speed_test: () => Promise.reject(new Error('relay unreachable')) })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { user } = renderView(<MachineProvider uid={UID}><Create /></MachineProvider>)
  expect(screen.getByRole('button', { name: 'Checking this machine…' })).toBeDisabled()
  expect(await screen.findByRole('button', { name: 'Create loom' })).toBeEnabled()

  await user.type(nameInput(), 'Night Owls')
  await user.click(createButton())
  expect(await screen.findByText('Couldn’t reach the Shareloom server.')).toBeInTheDocument()
  expect(message()).not.toHaveTextContent(/below/)
  expect(core.calls.filter((c) => c.cmd === 'speed_test').length).toBeGreaterThanOrEqual(1)
  expect(createLoom).not.toHaveBeenCalled()
  warn.mockRestore()
})

it('runs a speed test first when internet and none is stored', async () => {
  let speedDone: (s: SpeedResult | null) => void = () => {}
  const runSpeedTest = vi.fn(() => new Promise<SpeedResult | null>((resolve) => { speedDone = resolve }))
  const { user } = renderView(<Create />, { machine: { snapshot: { ...apple36, speed: null }, speed: null, runSpeedTest } })
  await user.type(nameInput(), 'Night Owls')
  await user.click(createButton())
  expect(screen.getByRole('button', { name: 'Testing this machine…' })).toBeDisabled()
  expect(runSpeedTest).toHaveBeenCalledTimes(1)
  expect(createLoom).not.toHaveBeenCalled()

  await act(async () => speedDone(sampleSpeed))
  expect(createLoom).toHaveBeenCalledTimes(1)
  expect(lastCreate()[1].machine).toEqual({ ...apple36, speed: { ...sampleSpeed, at: expect.any(Timestamp) } })
  expect(await screen.findByRole('heading', { level: 2, name: 'Night Owls is ready' })).toBeInTheDocument()
  expect(screen.queryByText(/Couldn’t reach/)).toBeNull()
})

it('sends whole-number minimums even when a field was never blurred', async () => {
  const { user } = renderView(<Create />)
  await user.type(nameInput(), 'Night Owls')
  const cpu = screen.getByRole('spinbutton', { name: 'CPU' })
  await user.clear(cpu)
  await user.type(cpu, '4.5{Enter}')
  expect(createLoom).toHaveBeenCalledTimes(1)
  expect(lastCreate()[0].minimums.cpuCores).toBe(5)
  expect(lastCreate()[0].cap).toBe(8)
})

it('creates once on a double click and shows the ID with Copy', async () => {
  const { user } = renderView(<Create />)
  await user.type(nameInput(), '  Night Owls  ')
  await user.type(screen.getByRole('textbox', { name: 'One-line description' }), 'Late drafts. ')
  // The write stays in flight across both clicks.
  let created: (id: string) => void = () => {}
  vi.mocked(createLoom).mockImplementation(() => new Promise<string>((resolve) => { created = resolve }))
  await user.dblClick(createButton())
  expect(createLoom).toHaveBeenCalledTimes(1)
  expect(createButton()).toBeDisabled()
  await act(async () => created(NEW_ID))

  expect(createLoom).toHaveBeenCalledTimes(1)
  expect(createLoom).toHaveBeenCalledWith(
    {
      name: 'Night Owls', description: 'Late drafts.', modelId: 'qwen3-8b-q4km', network: 'internet', layout: 'copies',
      visibility: 'public', cap: 8, minimums: DEFAULT_MINIMUMS,
    },
    { uid: UID, displayName: 'Mira Lindqvist', machine: apple36, nodeId: sampleIdentity.nodeId, city: null },
  )
  const title = await screen.findByRole('heading', { level: 2, name: 'Night Owls is ready' })
  expect(title).toHaveFocus()
  expect(screen.getByText(NEW_ID)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Copy loom ID' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the loom ID' })).toHaveAccessibleDescription('Also listed in Discover.')
  expect(screen.getByText('Each member needs about 7.3 GB.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Open loom' })).toHaveAttribute('href', `#loom/${NEW_ID}`)
  expect(announce).toHaveBeenCalledWith('Loom created')

  await user.click(screen.getByRole('button', { name: 'Create another' }))
  expect(nameInput()).toHaveValue('')
  expect(nameInput()).toHaveFocus()
  expect(screen.getByRole('textbox', { name: 'One-line description' })).toHaveValue('')
})

it('lan create sends null speed minimums', async () => {
  vi.mocked(useSession).mockReturnValue({ user: { uid: UID } as User, displayName: `Mira ${'L'.repeat(90)}`, identity: sampleIdentity })
  const { user } = renderView(<Create />)
  await user.type(nameInput(), 'Flat Server')
  const down = screen.getByRole('spinbutton', { name: 'Download' })
  await user.clear(down)
  await user.type(down, '70')

  await user.click(pick('Network', 'Local network'))
  expect(screen.queryByRole('spinbutton', { name: 'Download' })).toBeNull()
  await user.click(pick('Network', 'Internet'))
  expect(screen.getByRole('spinbutton', { name: 'Download' })).toHaveValue(70)
  expect(screen.getByRole('spinbutton', { name: 'Latency' })).toHaveValue(150)

  await user.click(pick('Network', 'Local network'))
  await user.click(pick('Visibility', 'Private'))
  await user.click(createButton())
  expect(createLoom).toHaveBeenCalledTimes(1)
  const [input, owner] = lastCreate()
  expect(input.network).toBe('lan')
  expect(input.visibility).toBe('private')
  expect(input.minimums).toEqual({ ...DEFAULT_MINIMUMS, downMbps: null, upMbps: null, latencyMs: null })
  expect(owner.displayName).toHaveLength(80)
  expect(await screen.findByRole('button', { name: 'About the loom ID' })).toHaveAccessibleDescription('Private: this ID is the only way in.')
  expect(screen.getByText('Qwen3 8B starts at about 7.3 GB across members.')).toBeInTheDocument()
})
