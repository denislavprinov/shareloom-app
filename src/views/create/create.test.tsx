import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { artFor, artUrl } from '../../components/art'
import { createLoom, type NewLoom } from '../../data/looms'
import { clearMocks, mockCommands, sampleIdentity, sampleSpeed } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { apple36, cpu16, internetPublic, members, models } from '../common/fixtures'
import { MachineProvider } from '../common/MachineContext'
import { renderView } from '../common/test-utils'
import { Create } from './Create'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.0' }))
vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/looms', async (importOriginal) => ({
  givenTotalGB: (await importOriginal<typeof import('../../data/looms')>()).givenTotalGB,
  createLoom: vi.fn(),
}))
vi.mock('../../data/machines', () => ({ getMachine: vi.fn(async () => null), saveMachine: vi.fn(async () => {}) }))

const UID = 'u-mira'
const NEW_ID = 'LM-T4GN-8RVA'
const HERE = { modelId: 'qwen3-8b-q4km', bytes: 5_027_783_488, complete: true }   // 4.68 in GiB
const SMALL = /Qwen3 8B/
const MID = /Qwen3\.8 27B/
const BIG = /Qwen3 32B/
const TOO_BIG = 'A full copy takes 38 GB and this machine can use 27 GB. Use Split.'

const nameInput = () => screen.getByRole('textbox', { name: 'Name' })
const createButton = () => screen.getByRole('button', { name: 'Create loom' })
const noCreateButton = () => expect(screen.queryByRole('button', { name: 'Create loom' })).toBeNull()
const message = () => screen.getByRole('alert')
const preview = () => screen.getByRole('complementary', { name: 'Preview' })
const previewCard = () => preview().querySelector<HTMLElement>('.lc')!
const capacityTitle = () => preview().querySelector('.capacity__t')!
const pick = (group: string, option: string) => within(screen.getByRole('group', { name: group })).getByRole('button', { name: option })
const lastCreate = () => vi.mocked(createLoom).mock.lastCall as [NewLoom, Parameters<typeof createLoom>[1]]
const form = () => document.getElementById('create-form')!

const memory = () => screen.getByRole('slider', { name: 'Memory to give' })
const noMemorySlider = () => expect(screen.queryByRole('slider', { name: 'Memory to give' })).toBeNull()
const compute = () => screen.getByRole('slider', { name: /^GPU to give/ })
const capSlider = () => screen.getByRole('slider', { name: 'Participant cap' })
const setCap = (n: number) => fireEvent.change(capSlider(), { target: { value: String(n) } })
// The memory slider's stops run 1, 1.5, 2, …: 18 GB is stop 34.
const give = (gb: number) => fireEvent.change(memory(), { target: { value: String((gb - 1) * 2) } })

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

it('no minimums fields', () => {
  renderView(<Create />)
  expect(screen.queryByRole('heading', { name: 'Minimums' })).toBeNull()
  expect(screen.queryAllByRole('spinbutton')).toEqual([])
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it('layout defaults to split', () => {
  renderView(<Create />)
  expect(pick('Layout', 'Split')).toHaveAttribute('aria-pressed', 'true')
  expect(pick('Layout', 'Copies')).toHaveAttribute('aria-pressed', 'false')
  expect(screen.getByText('Each machine holds the part it gives.')).toBeInTheDocument()
  expect(memory()).toBeInTheDocument()
})

it('q reads "…It can’t change after you create the loom."', () => {
  renderView(<Create />)
  expect(screen.getByRole('button', { name: 'About what you give' })).toHaveAccessibleDescription(
    'There are no minimums. You choose, then each member chooses before they join. It can’t change after you create the loom.',
  )
})

it('hero art follows the chosen model', async () => {
  const { user, container } = renderView(<Create />)
  const art = () => container.querySelector('.hero__art')
  expect(art()).toHaveAttribute('src', artUrl(artFor('qwen3-8b-q4km')))
  await user.click(screen.getByRole('radio', { name: BIG }))
  expect(art()).toHaveAttribute('src', artUrl(artFor('qwen3-32b-q8')))
  expect(container.querySelector('.hero')).toHaveClass(`t${5}`)
})

it('each model card says what it needs and what it downloads', async () => {
  const { user } = renderView(<Create />)
  const card = screen.getByRole('radio', { name: MID }).closest('label')!
  expect(card).toHaveTextContent('~22.2 GB')
  expect(card).toHaveTextContent('19 GB download')
  expect(card).not.toHaveClass('is-on')
  expect(screen.getAllByRole('radio')).toHaveLength(6)
  await user.click(screen.getByRole('radio', { name: MID }))
  expect(card).toHaveClass('is-on', 't3')
})

describe('split', () => {
  it('split: "That’s 81% of what Qwen3.8 27B needs."', async () => {
    const { user } = renderView(<Create />)
    await user.click(screen.getByRole('radio', { name: MID }))
    give(18)
    expect(screen.getByText('That’s 81% of what Qwen3.8 27B needs.')).toBeInTheDocument()
  })

  it('"An equal share is 7.5 GB" Use', async () => {
    const { user } = renderView(<Create />)
    await user.click(screen.getByRole('radio', { name: MID }))
    setCap(3)
    give(18)
    expect(screen.getByText('An equal share is 7.5 GB')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Use' }))
    expect(memory()).toHaveAttribute('aria-valuetext', '7.5 GB')
    expect(screen.queryByRole('button', { name: 'Use' })).toBeNull()
  })

  it('starts at an equal share and follows the cap until a pick', async () => {
    const { user } = renderView(<Create />)
    await user.click(screen.getByRole('radio', { name: MID }))
    expect(memory()).toHaveAttribute('aria-valuetext', '3 GB')   // 22.2 / 8, up to a half
    setCap(3)
    expect(memory()).toHaveAttribute('aria-valuetext', '7.5 GB')
    give(18)
    setCap(5)
    expect(memory()).toHaveAttribute('aria-valuetext', '18 GB')
  })

  it('a model change resets the amount to the new model’s share', async () => {
    const { user } = renderView(<Create />)
    await user.click(screen.getByRole('radio', { name: MID }))
    give(18)
    await user.click(screen.getByRole('radio', { name: SMALL }))
    expect(memory()).toHaveAttribute('aria-valuetext', '1 GB')   // 7.3 / 8, up to a half
  })

  it('an equal share is held to what this machine can give', () => {
    renderView(<Create />, { machine: { snapshot: { ...cpu16, usableModelMemoryGB: 2.2 } } })
    setCap(2)
    expect(memory()).toHaveAttribute('aria-valuetext', '2.2 GB')
  })

  it('over free memory warns and doesn’t block', async () => {
    const mine = [{
      loom: internetPublic, role: 'member' as const, model: models[0], config: null, runtime: null,
      member: { ...members[1], machineId: apple36.machineId, givenMemoryGB: 23.3, computePct: 80 },
    }]
    const { user, container } = renderView(<Create />, { looms: { mine } })
    await user.click(screen.getByRole('radio', { name: MID }))
    give(18)
    expect(container.querySelector('.hint--warn')).toHaveTextContent('Other looms take 23.3 of 27 GB. Past 3.7 GB this loom waits until you pause one.')
    await user.type(nameInput(), 'Night Owls')
    await user.click(createButton())
    expect(createLoom).toHaveBeenCalledOnce()
    expect(lastCreate()[1].given).toEqual({ memoryGB: 18, computePct: 80 })
  })

  it('compute starts at 80', () => {
    renderView(<Create />)
    expect(compute()).toHaveValue('80')
  })
})

describe('copies', () => {
  it('copies "A full copy always takes X GB."', async () => {
    const { user } = renderView(<Create />)
    await user.click(pick('Layout', 'Copies'))
    expect(screen.getByText('A full copy always takes 7.3 GB.')).toBeInTheDocument()
    noMemorySlider()
  })

  it('too big: warn "A full copy takes 38 GB and this machine can use 27 GB. Use Split.", no Create link', async () => {
    const { user } = renderView(<Create />)
    await user.click(pick('Layout', 'Copies'))
    await user.click(screen.getByRole('radio', { name: BIG }))
    expect(screen.getByText(TOO_BIG)).toBeInTheDocument()
    noCreateButton()

    await user.click(pick('Layout', 'Split'))
    expect(screen.queryByText(TOO_BIG)).toBeNull()
    expect(createButton()).toBeEnabled()
  })

  it('too big blocks submit: fireEvent.submit(document.getElementById(\'create-form\')!), createLoom not called', async () => {
    const { user } = renderView(<Create />)
    await user.type(nameInput(), 'Night Owls')
    await user.click(pick('Layout', 'Copies'))
    await user.click(screen.getByRole('radio', { name: BIG }))
    fireEvent.submit(form())
    expect(createLoom).not.toHaveBeenCalled()
  })

  it('Copies then Local network: the slider shows, no too-big warning', async () => {
    const { user } = renderView(<Create />)
    await user.type(nameInput(), 'Flat Server')
    await user.click(pick('Layout', 'Copies'))
    await user.click(screen.getByRole('radio', { name: BIG }))
    await user.click(pick('Network', 'Local network'))
    expect(memory()).toBeInTheDocument()
    expect(screen.queryByText(TOO_BIG)).toBeNull()
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull()
    expect(screen.getByText('Seats don’t promise memory. If every seat is taken and it’s still short, raise the cap or remove a small giver.')).toBeInTheDocument()

    await user.click(createButton())
    const [input, owner] = lastCreate()
    expect(input).toMatchObject({ network: 'lan', layout: 'split' })
    expect(owner.given).toEqual({ memoryGB: 5, computePct: 80 })   // 38 / 8, up to a half: not the whole model
  })

  it('a copy gives the whole model', async () => {
    const { user } = renderView(<Create />)
    await user.type(nameInput(), 'Night Owls')
    await user.click(pick('Layout', 'Copies'))
    await user.click(createButton())
    expect(lastCreate()[0].layout).toBe('copies')
    expect(lastCreate()[1].given).toEqual({ memoryGB: 7.3, computePct: 80 })
    expect(await screen.findByText('Every member holds a full copy, 7.3 GB.')).toBeInTheDocument()
  })
})

describe('what stops a create', () => {
  it('limit under 1 GB on split: "This machine can’t give 1 GB", no Create link, fireEvent.submit, createLoom not called', async () => {
    const { user } = renderView(<Create />, { machine: { snapshot: { ...cpu16, usableModelMemoryGB: 0.5 } } })
    await user.type(nameInput(), 'Night Owls')
    expect(screen.getByText('This machine can’t give 1 GB')).toBeInTheDocument()
    noCreateButton()
    fireEvent.submit(form())
    expect(createLoom).not.toHaveBeenCalled()
  })

  it('no snapshot yet: no GiveFields, submit reads "Checking this machine…" and is disabled', async () => {
    const { user } = renderView(<Create />, { machine: { snapshot: null } })
    await user.type(nameInput(), 'Night Owls')
    expect(screen.queryByRole('heading', { name: 'What you give' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Checking this machine…' })).toBeDisabled()
    fireEvent.submit(form())
    expect(createLoom).not.toHaveBeenCalled()
  })

  it('disk short: "Not enough disk: N GB short."', async () => {
    const { user } = renderView(<Create />, { machine: { snapshot: { ...apple36, freeDiskGB: 3 } } })
    await user.type(nameInput(), 'Night Owls')
    // Qwen3 8B on split internet at its 1 GB share: 5 GB for the file and 1 GB of cache.
    expect(screen.getByText('Not enough disk: 3 GB short.')).toHaveClass('hint--warn')
    expect(createButton()).toBeDisabled()
    fireEvent.submit(form())
    expect(createLoom).not.toHaveBeenCalled()
  })

  it('split internet’s need grows with the amount, up to the file again', () => {
    renderView(<Create />, { machine: { snapshot: { ...apple36, freeDiskGB: 6 } } })
    expect(screen.queryByText(/Not enough disk/)).toBeNull()
    expect(createButton()).toBeEnabled()
    give(2)
    expect(screen.getByText('Not enough disk: 1 GB short.')).toBeInTheDocument()
    expect(createButton()).toBeDisabled()
  })

  it('a copy needs only the file', async () => {
    const { user } = renderView(<Create />, { machine: { snapshot: { ...apple36, freeDiskGB: 5 } } })
    expect(screen.getByText('Not enough disk: 1 GB short.')).toBeInTheDocument()
    await user.click(pick('Layout', 'Copies'))
    expect(screen.queryByText(/Not enough disk/)).toBeNull()
    expect(createButton()).toBeEnabled()
  })

  it('creates on a model already here with almost no free disk', async () => {
    const { user } = renderView(<Create />, { machine: { snapshot: { ...apple36, freeDiskGB: 0.1 } }, looms: { diskUsage: [HERE] } })
    const option = screen.getByRole('radio', { name: SMALL })
    expect(option.closest('label')).toHaveTextContent('5 GB · On this machine')
    await user.click(option)
    await user.click(pick('Layout', 'Copies'))
    await user.type(nameInput(), 'Night Owls')
    await user.click(createButton())
    expect(createLoom).toHaveBeenCalledOnce()
  })

  it('a partial download is not On this machine', () => {
    renderView(<Create />, { looms: { diskUsage: [{ ...HERE, complete: false }] } })
    expect(screen.getByRole('radio', { name: SMALL }).closest('label')).not.toHaveTextContent('On this machine')
  })

  it('no message, no warning dot: the alert stays in the tree, bare', () => {
    renderView(<Create />)
    expect(message()).toBeEmptyDOMElement()
    expect(message()).not.toHaveClass('hint--warn')
  })

  it('validates the name before anything else', async () => {
    const { user } = renderView(<Create />)
    await user.click(createButton())
    expect(message()).toHaveTextContent('Name the loom.')
    expect(nameInput()).toHaveFocus()
    expect(nameInput()).toHaveAttribute('aria-invalid', 'true')

    await user.type(nameInput(), ' ab ')
    await user.click(createButton())
    expect(message()).toHaveTextContent('Use 3 to 40 characters.')
    expect(nameInput()).toHaveFocus()
    expect(createLoom).not.toHaveBeenCalled()

    // Three code points pass the lower bound, though the emoji takes two UTF-16 units.
    await user.clear(nameInput())
    await user.type(nameInput(), 'ab😀')
    await user.click(createButton())
    expect(createLoom).toHaveBeenCalledOnce()
  })

  it('a failed write says so and stays on the form', async () => {
    vi.mocked(createLoom).mockRejectedValue(new Error('offline'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { user } = renderView(<Create />)
    await user.type(nameInput(), 'Night Owls')
    await user.click(createButton())
    expect(await screen.findByText('Couldn’t create the loom. Try again.')).toBeInTheDocument()
    expect(createButton()).toBeEnabled()
    warn.mockRestore()
  })
})

describe('the preview', () => {
  it('preview card follows the draft and the label follows mode and visibility', async () => {
    const { user } = renderView(<Create />)
    const card = within(preview())
    expect(card.getByText('Preview in Discover')).toBeInTheDocument()
    expect(card.getByText('Name your loom')).toBeInTheDocument()
    expect(card.getByText('Mira Lindqvist')).toBeInTheDocument()
    expect(card.getByRole('img', { name: '1 of 8 seats taken' })).toBeInTheDocument()

    await user.type(nameInput(), '  Night Owls ')
    await user.type(screen.getByRole('textbox', { name: 'One-line description' }), 'Late drafts.')
    expect(card.getByRole('heading', { level: 3, name: 'Night Owls' })).toBeInTheDocument()
    expect(card.getByText('Late drafts.')).toBeInTheDocument()
    expect(card.getByText('Internet · Split')).toBeInTheDocument()
    await user.click(pick('Layout', 'Copies'))
    expect(card.getByText('Internet')).toBeInTheDocument()

    await user.click(pick('Network', 'Local network'))
    expect(card.getByText('Preview, on this network')).toBeInTheDocument()
    expect(card.getByText('Local')).toBeInTheDocument()
    expect(screen.getByText('Same network only.')).toBeInTheDocument()

    await user.click(pick('Visibility', 'Private'))
    expect(card.getByText('Preview, as seen with the ID')).toBeInTheDocument()
    await user.click(pick('Network', 'Internet'))
    expect(card.getByText('Preview, as seen with the ID')).toBeInTheDocument()
    await user.click(pick('Visibility', 'Public'))
    expect(card.getByText('Preview in Discover')).toBeInTheDocument()
  })

  it('the card counts what you give', async () => {
    const { user } = renderView(<Create />)
    await user.click(screen.getByRole('radio', { name: MID }))
    setCap(3)
    give(18)
    expect(within(previewCard()).getByText('18 of 22.2 GB given')).toBeInTheDocument()
    expect(within(previewCard()).getByText('4.2 GB to go')).toBeInTheDocument()
    expect(within(previewCard()).getByRole('img', { name: '1 of 3 seats taken' })).toBeInTheDocument()
  })

  it('capacity "It starts when members bring 4.2 GB more. 2 seats left."', async () => {
    const { user } = renderView(<Create />)
    await user.click(screen.getByRole('radio', { name: MID }))
    setCap(3)
    give(18)
    expect(within(preview()).getByText('It starts when members bring 4.2 GB more. 2 seats left.')).toBeInTheDocument()
    expect(capacityTitle()).toHaveTextContent('18 of 22.2 GB given')
    expect(within(preview()).getByRole('img', { name: 'You 18 GB, still needed 4.2 GB' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'About how this is counted' }))
      .toHaveAccessibleDescription('Members bring what they choose. Nothing checks that the seats add up to the model.')
  })

  it('"raise the cap or remove a small giver."', () => {
    renderView(<Create />)
    expect(within(preview()).getByText('Seats don’t promise memory. If every seat is taken and it’s still short, raise the cap or remove a small giver.')).toBeInTheDocument()
  })

  it('giving the whole model needs nobody else', () => {
    renderView(<Create />)
    fireEvent.change(memory(), { target: { value: memory().getAttribute('max') } })
    expect(within(preview()).getByText('You cover the whole model. It runs on this machine until members join.')).toBeInTheDocument()
    expect(within(preview()).getByRole('img', { name: 'You 7.3 GB' })).toBeInTheDocument()
    expect(within(previewCard()).getByText('Has enough')).toBeInTheDocument()
  })

  it('copies: a full copy on every machine', async () => {
    const { user } = renderView(<Create />)
    await user.click(pick('Layout', 'Copies'))
    expect(capacityTitle()).toHaveTextContent('A full copy on every machine')
    expect(within(preview()).getByText('Every member holds a full copy, 7.3 GB. A machine that can’t hold it can’t join.')).toBeInTheDocument()
    expect(within(preview()).queryByText(/Seats don’t promise/)).toBeNull()
    expect(within(previewCard()).getByText('A full copy on each machine')).toBeInTheDocument()
  })
})

it('Split is offered under Internet only and is sent', async () => {
  const { user } = renderView(<Create />)
  expect(screen.getByRole('button', { name: 'About models' }))
    .toHaveAccessibleDescription('Memory the model needs. Across the loom, or on each member with Copies.')
  expect(screen.getByRole('button', { name: 'About Internet mode' }))
    .toHaveAccessibleDescription('Machines join from anywhere. Layout sets how they hold the model.')
  await user.click(pick('Layout', 'Copies'))
  expect(screen.getByText('A full copy on every machine.')).toBeInTheDocument()   // the layout's hint
  await user.click(pick('Layout', 'Split'))
  await user.type(nameInput(), 'Night Owls')
  await user.click(screen.getByRole('radio', { name: BIG }))        // 38 GB: more than this machine's 27
  await user.click(createButton())
  expect(await screen.findByRole('heading', { level: 1, name: 'Night Owls is ready' })).toBeInTheDocument()
  expect(createLoom).toHaveBeenCalledOnce()
  expect(lastCreate()[0]).toMatchObject({ network: 'internet', layout: 'split' })
  await user.click(screen.getByRole('button', { name: 'Create another' }))
  await user.click(pick('Network', 'Local network'))
  expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull()
})

it('relay down doesn’t stop a create', async () => {
  const core = mockCommands({ speed_test: () => Promise.reject(new Error('relay unreachable')) })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { user } = renderView(<MachineProvider uid={UID}><Create /></MachineProvider>)
  expect(screen.getByRole('button', { name: 'Checking this machine…' })).toBeDisabled()
  expect(await screen.findByRole('button', { name: 'Create loom' })).toBeEnabled()

  await user.type(nameInput(), 'Night Owls')
  const speedTests = () => core.calls.filter((c) => c.cmd === 'speed_test').length
  const before = speedTests()
  await user.click(createButton())
  expect(await screen.findByRole('heading', { level: 1, name: 'Night Owls is ready' })).toBeInTheDocument()
  expect(createLoom).toHaveBeenCalledOnce()
  expect(speedTests()).toBe(before)
  warn.mockRestore()
})

it('createLoom gets given and no speed test runs', async () => {
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  const machine = { ...apple36, speed: null }
  const { user } = renderView(<Create />, { machine: { snapshot: machine, speed: null, runSpeedTest } })
  await user.type(nameInput(), 'Night Owls')
  await user.click(screen.getByRole('radio', { name: MID }))
  setCap(3)
  give(18)
  fireEvent.change(compute(), { target: { value: '70' } })
  await user.click(createButton())
  expect(createLoom).toHaveBeenCalledExactlyOnceWith(
    { name: 'Night Owls', description: '', modelId: 'qwen3.8-27b-q4km', network: 'internet', layout: 'split', visibility: 'public', cap: 3 },
    { uid: UID, displayName: 'Mira Lindqvist', machine, nodeId: sampleIdentity.nodeId, city: null, given: { memoryGB: 18, computePct: 70 } },
  )
  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(await screen.findByRole('heading', { level: 1, name: 'Night Owls is ready' })).toBeInTheDocument()
})

it('Enter in a field submits', async () => {
  const { user } = renderView(<Create />)
  await user.type(nameInput(), 'Night Owls{Enter}')
  expect(createLoom).toHaveBeenCalledOnce()
  expect(lastCreate()[0].cap).toBe(8)
})

describe('Created', () => {
  it('Created: "You give 18 of the 22.2 GB it needs. It starts when members bring 4.2 GB more.", Loom ID in DotNumeral, Copy, Open loom, Create another', async () => {
    const { user, container } = renderView(<Create />)
    await user.type(nameInput(), 'Night Owls')
    await user.click(screen.getByRole('radio', { name: MID }))
    give(18)
    await user.click(createButton())
    expect(await screen.findByText('You give 18 of the 22.2 GB it needs. It starts when members bring 4.2 GB more.')).toBeInTheDocument()
    expect(screen.getByText(NEW_ID)).toHaveClass('dn', 'dn--l')
    expect(screen.getByRole('button', { name: 'Copy loom ID' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open loom' })).toHaveAttribute('href', `#loom/${NEW_ID}`)
    expect(screen.getByRole('button', { name: 'Create another' })).toBeInTheDocument()
    expect(container.querySelector('.done .hero__art')).toHaveAttribute('src', artUrl(artFor('qwen3.8-27b-q4km')))
  })

  it('a public lan loom is shown on its network', async () => {
    const { user } = renderView(<Create />)
    await user.type(nameInput(), 'Flat Server')
    await user.click(pick('Network', 'Local network'))
    await user.click(createButton())
    expect(await screen.findByRole('button', { name: 'About the loom ID' })).toHaveAccessibleDescription('Shown to machines on this network.')
  })

  it('Created when it covers the model says nothing about members', async () => {
    const { user } = renderView(<Create />)
    await user.type(nameInput(), 'Night Owls')
    fireEvent.change(memory(), { target: { value: memory().getAttribute('max') } })
    await user.click(createButton())
    expect(await screen.findByText('You give 7.3 of the 7.3 GB it needs.')).toBeInTheDocument()
    expect(screen.queryByText(/members/)).toBeNull()
  })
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
    { name: 'Night Owls', description: 'Late drafts.', modelId: 'qwen3-8b-q4km', network: 'internet', layout: 'split', visibility: 'public', cap: 8 },
    { uid: UID, displayName: 'Mira Lindqvist', machine: apple36, nodeId: sampleIdentity.nodeId, city: null, given: { memoryGB: 1, computePct: 80 } },
  )
  const title = await screen.findByRole('heading', { level: 1, name: 'Night Owls is ready' })
  expect(title).toHaveFocus()
  expect(screen.getByText(NEW_ID)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Copy loom ID' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the loom ID' })).toHaveAccessibleDescription('Also listed in Discover.')
  expect(screen.getByRole('link', { name: 'Open loom' })).toHaveAttribute('href', `#loom/${NEW_ID}`)
  expect(announce).toHaveBeenCalledWith('Loom created')

  await user.click(screen.getByRole('button', { name: 'Create another' }))
  expect(nameInput()).toHaveValue('')
  expect(nameInput()).toHaveFocus()
  expect(screen.getByRole('textbox', { name: 'One-line description' })).toHaveValue('')
})

it('lan create sends no minimums and what this machine gives', async () => {
  vi.mocked(useSession).mockReturnValue({ user: { uid: UID } as User, displayName: `Mira ${'L'.repeat(90)}`, identity: sampleIdentity })
  const { user } = renderView(<Create />)
  await user.type(nameInput(), 'Flat Server')
  await user.click(pick('Network', 'Local network'))
  await user.click(pick('Visibility', 'Private'))
  await user.click(createButton())
  expect(createLoom).toHaveBeenCalledTimes(1)
  const [input, owner] = lastCreate()
  expect(input.network).toBe('lan')
  expect(input.visibility).toBe('private')
  expect(input).not.toHaveProperty('minimums')
  expect(owner.displayName).toHaveLength(80)
  expect(owner.given).toEqual({ memoryGB: 1, computePct: 80 })
  expect(await screen.findByRole('button', { name: 'About the loom ID' })).toHaveAccessibleDescription('Private: this ID is the only way in.')
})
