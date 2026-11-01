import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import { getLoom, subscribePublicLooms } from '../../data/looms'
import type { JoinRequest, Loom } from '../../data/types'
import type { LanBeacon } from '../../ipc/commands'
import { clearMocks, mockCommands } from '../../ipc/mocks'
import { apple36, fullLoom, internetPublic, lanPublic, models, privateLoom, requests, splitPublic } from '../common/fixtures'
import type { MyLoom } from '../common/LoomsContext'
import { renderView } from '../common/test-utils'
import { Discover } from './Discover'

vi.mock('../../data/looms', () => ({ subscribePublicLooms: vi.fn(), getLoom: vi.fn() }))

const NETWORK_ID = apple36.networkId as string
const HERE = { modelId: 'qwen3-8b-q4km', bytes: 5_027_783_488, complete: true }   // 4.68 in GiB

const belowRam: Loom = {
  ...internetPublic, id: 'LM-R4MX-64GB', name: 'Big Context Club', description: 'Long documents, read whole.',
  ownerUid: 'u-ada', ownerName: 'Ada Brandt', minimums: { ...internetPublic.minimums, ramGB: 64 },
}
const requestedLoom: Loom = {
  ...internetPublic, id: 'LM-RQ5T-7NVD', name: 'Poetry Workshop', description: 'Line edits.', ownerUid: 'u-jonas', ownerName: 'Jonas Berg',
}
const memberLoom: Loom = {
  ...internetPublic, id: 'LM-MBR2-9KHW', name: 'Climbing Wall', description: 'Route notes.', ownerUid: 'u-noor', ownerName: 'Noor Haddad',
}
const noSpeedMinimums: Loom = {
  ...internetPublic, id: 'LM-N0SP-3EDS', name: 'Slow Readers', description: 'No rush.', ownerUid: 'u-kai', ownerName: 'Kai Okafor',
  minimums: { ...internetPublic.minimums, downMbps: null, upMbps: null, latencyMs: null },
}
const unknownModel: Loom = { ...internetPublic, id: 'LM-NEW1-M0DX', name: 'Future Model Loom', modelId: 'from-a-newer-app' }

const myRequest: JoinRequest = { ...requests[0], uid: 'u-mira', loomId: requestedLoom.id, displayName: 'Mira Lindqvist' }
const membership: MyLoom = { loom: memberLoom, role: 'member', model: models[0], config: null, runtime: null }

const beacon = (b: Partial<LanBeacon>): LanBeacon => ({
  loomKey: '0123456789abcdef', loomId: null, name: null, modelId: null, machineId: 'm-other', networkId: NETWORK_ID, ...b,
})

/** `subscribePublicLooms` calls back at once with `list`. */
function publish(list: Loom[]) {
  vi.mocked(subscribePublicLooms).mockImplementation((cb) => {
    cb(list)
    return () => {}
  })
}

const region = (name: string) => screen.getByRole('region', { name })
const card = (name: string) => screen.getByRole('heading', { level: 3, name }).closest('article') as HTMLElement
const loomIdInput = () => screen.getByRole('textbox', { name: 'Loom ID' })

let core: ReturnType<typeof mockCommands>

beforeEach(() => {
  publish([])
  vi.mocked(getLoom).mockResolvedValue(null)
  core = mockCommands()
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.resetAllMocks()
  vi.useRealTimers()
  history.replaceState(null, '', '#')
})

describe('Discover', () => {
  it('lists public looms with their card states', async () => {
    publish([internetPublic, belowRam, fullLoom, requestedLoom, memberLoom])
    const { user } = renderView(<Discover />, {
      looms: { mine: [membership], pending: [{ loom: requestedLoom, request: myRequest }] },
    })
    expect(screen.getByRole('heading', { level: 1, name: 'Discover' })).toBeInTheDocument()
    const listed = within(region('Public looms'))
    expect(listed.getAllByRole('article')).toHaveLength(5)
    expect(within(card('Translators’ Guild')).getByText('You qualify')).toBeInTheDocument()
    expect(within(card('Big Context Club')).getByText('Below minimum: RAM')).toBeInTheDocument()
    expect(within(card('Indie Game Writers')).getByText('Full')).toBeInTheDocument()
    expect(within(card('Poetry Workshop')).getByText('Requested')).toBeInTheDocument()
    expect(within(card('Climbing Wall')).getByText('You’re a member')).toBeInTheDocument()
    expect(within(card('Big Context Club')).queryByRole('button')).toBeNull()
    expect(within(card('Indie Game Writers')).queryByRole('button')).toBeNull()
    expect(screen.getByText('5 looms')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Join Translators’ Guild' }))
    expect(location.hash).toBe('#join-check/LM-T4GN-8RVA')
    await user.click(screen.getByRole('button', { name: 'View request to Poetry Workshop' }))
    expect(location.hash).toBe('#join-check/LM-RQ5T-7NVD')
    await user.click(screen.getByRole('button', { name: 'Open Climbing Wall' }))
    expect(location.hash).toBe('#loom/LM-MBR2-9KHW')
  })

  it('shows Internet · Split on split cards', () => {
    publish([internetPublic, splitPublic])
    renderView(<Discover />)
    expect(within(card('Night Owls Inference')).getByText('Internet · Split')).toBeInTheDocument()
    expect(within(card('Translators’ Guild')).getByText('Internet', { selector: '.net-chip' })).toBeInTheDocument()
  })

  it('search filters and updates the count "1 of 3 looms"', async () => {
    publish([internetPublic, belowRam, fullLoom])
    const { user } = renderView(<Discover />)
    expect(screen.getByText('3 looms')).toBeInTheDocument()
    const search = screen.getByRole('searchbox', { name: 'Search looms' })

    await user.type(search, 'SOFIA')   // owner, any case
    expect(screen.getByText('1 of 3 looms')).toBeInTheDocument()
    expect(within(region('Public looms')).getAllByRole('article')).toHaveLength(1)
    expect(card('Translators’ Guild')).toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'lore checks')   // description
    expect(screen.getByText('1 of 3 looms')).toBeInTheDocument()
    expect(card('Indie Game Writers')).toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'qwen3 8b')   // model name: all three match
    expect(screen.getByText('3 looms')).toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'nothing like this')
    expect(screen.getByText('0 of 3 looms')).toBeInTheDocument()
    expect(within(region('Public looms')).getByText('No looms match.')).toBeInTheDocument()
  })

  it('qualify filter hides looms with failed or unknown checks', async () => {
    publish([internetPublic, belowRam, noSpeedMinimums])
    const { user } = renderView(<Discover />, { machine: { speed: null, snapshot: { ...apple36, speed: null } } })
    const only = screen.getByRole('checkbox', { name: 'Only looms I qualify for' })
    expect(only).not.toBeChecked()
    expect(within(region('Public looms')).getAllByRole('article')).toHaveLength(3)

    await user.click(only)
    expect(only).toBeChecked()
    expect(within(region('Public looms')).getAllByRole('article')).toHaveLength(1)
    expect(card('Slow Readers')).toBeInTheDocument()   // nothing failed, nothing unknown
    expect(screen.getByText('1 of 3 looms')).toBeInTheDocument()

    await user.click(only)
    expect(screen.getByText('3 looms')).toBeInTheDocument()
  })

  it('opens with the filter on from #discover?qualify=1', () => {
    publish([internetPublic, belowRam, fullLoom])
    renderView(<Discover />, { hash: '#discover?qualify=1' })
    expect(screen.getByRole('checkbox', { name: 'Only looms I qualify for' })).toBeChecked()
    expect(screen.queryByRole('heading', { level: 3, name: 'Big Context Club' })).toBeNull()
    expect(card('Indie Game Writers')).toBeInTheDocument()   // full, but this machine qualifies
    expect(screen.getByText('2 of 3 looms')).toBeInTheDocument()
  })

  it('shows public lan looms from the scan on this network only', async () => {
    const elsewhere: Loom = { ...lanPublic, id: 'LM-ZZ9Q-4WRT', name: 'Office Downstairs' }
    const turnedPrivate: Loom = { ...lanPublic, id: 'LM-PR1V-8ATE', name: 'Gone Private', visibility: 'private' }
    core = mockCommands({
      lan_scan: () => [
        beacon({ loomKey: 'aaaaaaaaaaaaaaaa', loomId: lanPublic.id, name: lanPublic.name, modelId: lanPublic.modelId }),
        beacon({ loomKey: 'aaaaaaaaaaaaaaaa', loomId: lanPublic.id, machineId: 'm-second' }),
        beacon({ loomKey: 'bbbbbbbbbbbbbbbb', loomId: elsewhere.id, networkId: 'ffffffffffffffff' }),
        beacon({ loomKey: 'cccccccccccccccc' }),   // private: key only
        beacon({ loomKey: 'dddddddddddddddd', loomId: turnedPrivate.id }),
      ],
    })
    const byId: Record<string, Loom> = { [lanPublic.id]: lanPublic, [elsewhere.id]: elsewhere, [turnedPrivate.id]: turnedPrivate }
    vi.mocked(getLoom).mockImplementation(async (id) => byId[id] ?? null)
    renderView(<Discover />)

    const lan = region('On this network')
    await waitFor(() => expect(within(lan).getAllByRole('article')).toHaveLength(1))
    expect(within(card('Kreuzberg Flatshare')).getByText('You qualify')).toBeInTheDocument()
    expect(within(card('Kreuzberg Flatshare')).getByText('Local')).toBeInTheDocument()
    expect(core.calls.filter((c) => c.cmd === 'lan_scan')).toEqual([{ cmd: 'lan_scan', args: { timeoutMs: 2000 } }])
    expect(vi.mocked(getLoom).mock.calls.map(([id]) => id).sort()).toEqual([lanPublic.id, turnedPrivate.id].sort())
    expect(screen.queryByText('Office Downstairs')).toBeNull()
    expect(screen.queryByText('Gone Private')).toBeNull()
    expect(within(lan).getByText('Home-5G')).toBeInTheDocument()
    expect(screen.getByText('1 looms')).toBeInTheDocument()
  })

  it('scans again every 30 s while mounted', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { unmount } = renderView(<Discover />)
    const scans = () => core.calls.filter((c) => c.cmd === 'lan_scan').length
    expect(scans()).toBe(1)
    await act(async () => {
      vi.advanceTimersByTime(30_000)
    })
    expect(scans()).toBe(2)
    unmount()
    await act(async () => {
      vi.advanceTimersByTime(60_000)
    })
    expect(scans()).toBe(2)
  })

  it('a failed scan shows the empty line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    core = mockCommands({ lan_scan: () => Promise.reject({ code: 'error', message: 'mdns failed' }) })
    renderView(<Discover />)
    expect(await within(region('On this network')).findByText('No looms on this network.')).toBeInTheDocument()
    warn.mockRestore()
  })

  it('hides the network name when networkName is null', () => {
    const probe = { ...apple36, networkName: null }
    renderView(<Discover />, { machine: { probe, snapshot: { ...probe } } })
    expect(screen.queryByText('Home-5G')).toBeNull()
    expect(screen.queryByText('Offline')).toBeNull()
    expect(region('On this network').querySelector('.net-name')).toBeNull()   // no lone online dot either
  })

  it('shows Offline when networkId is null', () => {
    const probe = { ...apple36, networkId: null, networkName: null }
    renderView(<Discover />, { machine: { probe, snapshot: { ...probe } } })
    expect(within(region('On this network')).getByText('Offline')).toBeInTheDocument()
  })

  it('shows "Speed not tested" when no speed test exists', () => {
    publish([internetPublic])
    renderView(<Discover />, { machine: { speed: null, snapshot: { ...apple36, speed: null } } })
    expect(within(card('Translators’ Guild')).getByText('Speed not tested')).toBeInTheDocument()
    expect(within(card('Translators’ Guild')).getByRole('button', { name: 'Join Translators’ Guild' })).toBeInTheDocument()
  })

  it('a model already here doesn’t need its download again', () => {
    publish([internetPublic])
    renderView(<Discover />, { machine: { snapshot: { ...apple36, freeDiskGB: 0.1 } }, looms: { diskUsage: [HERE] } })
    expect(within(card('Translators’ Guild')).getByText('You qualify')).toBeInTheDocument()
  })

  it('shows "Checking this machine" until the machine is probed', () => {
    publish([internetPublic])
    renderView(<Discover />, { machine: { probe: null, snapshot: null } })
    expect(within(card('Translators’ Guild')).getByText('Checking this machine')).toBeInTheDocument()
  })

  it('leaves out looms whose model isn’t in this app’s catalogue', () => {
    publish([internetPublic, unknownModel])
    renderView(<Discover />)
    expect(screen.queryByText('Future Model Loom')).toBeNull()
    expect(screen.getByText('1 looms')).toBeInTheDocument()
  })

  it('says when there are no public looms yet', () => {
    renderView(<Discover />)
    expect(within(region('Public looms')).getByText('No public looms yet.')).toBeInTheDocument()
  })
})

describe('JoinById', () => {
  it.each([['lm 7k3q 92xd', '#join-check/LM-7K3Q-92XD']])('join with ID normalises %s', async (typed, hash) => {
    vi.mocked(getLoom).mockResolvedValue({ ...privateLoom, id: 'LM-7K3Q-92XD' })
    const { user } = renderView(<Discover />)
    await user.type(loomIdInput(), typed)
    await user.click(screen.getByRole('button', { name: 'Join with ID' }))
    await waitFor(() => expect(location.hash).toBe(hash))
    expect(getLoom).toHaveBeenCalledWith('LM-7K3Q-92XD')
  })

  it('join with ID: bad format message and focus', async () => {
    const { user } = renderView(<Discover />)
    const input = loomIdInput()
    await user.type(input, 'LM-12')
    await user.click(screen.getByRole('button', { name: 'Join with ID' }))
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription('IDs look like LM-7K3Q-92XD')
    expect(input).toHaveFocus()
    expect(getLoom).not.toHaveBeenCalled()

    await user.type(input, '3')
    expect(input).not.toHaveAttribute('aria-invalid', 'true')
    expect(screen.queryByText('IDs look like LM-7K3Q-92XD')).toBeNull()
  })

  it('join with ID: not found and closed messages', async () => {
    let answer!: (l: Loom | null) => void
    vi.mocked(getLoom).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const { user } = renderView(<Discover />)
    const input = loomIdInput()
    const join = screen.getByRole('button', { name: 'Join with ID' })
    await user.type(input, 'LM-7K3Q-92XD')
    await user.click(join)
    expect(join).toBeDisabled()
    await act(async () => answer(null))
    expect(join).toBeEnabled()
    expect(input).toHaveAccessibleDescription('No loom with that ID.')
    expect(location.hash).not.toContain('join-check')

    await user.clear(input)
    expect(screen.queryByText('No loom with that ID.')).toBeNull()
    vi.mocked(getLoom).mockResolvedValueOnce({ ...internetPublic, status: 'closed' })
    await user.type(input, internetPublic.id)
    await user.click(join)
    expect(await screen.findByText('That loom is closed.')).toBeInTheDocument()
    expect(location.hash).not.toContain('join-check')
  })

  it('join with ID goes to the loom when already a member', async () => {
    const { user } = renderView(<Discover />, { looms: { mine: [membership] } })
    await user.type(loomIdInput(), 'lm-mbr2-9khw')
    await user.click(screen.getByRole('button', { name: 'Join with ID' }))
    expect(location.hash).toBe('#loom/LM-MBR2-9KHW')
    expect(getLoom).not.toHaveBeenCalled()
  })
})
