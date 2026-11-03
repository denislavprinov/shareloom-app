import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import { getLoom, subscribePublicLooms } from '../../data/looms'
import type { JoinRequest, Loom } from '../../data/types'
import type { LanBeacon } from '../../ipc/commands'
import { clearMocks, mockCommands } from '../../ipc/mocks'
import { apple36, fullLoom, internetPublic, lanPublic, members, models, privateLoom, requests, splitPublic } from '../common/fixtures'
import type { MyLoom } from '../common/LoomsContext'
import { renderView } from '../common/test-utils'
import { Discover } from './Discover'

vi.mock('../../data/looms', async (importOriginal) => ({
  givenTotalGB: (await importOriginal<typeof import('../../data/looms')>()).givenTotalGB,
  subscribePublicLooms: vi.fn(), getLoom: vi.fn(),
}))

const NETWORK_ID = apple36.networkId as string
const HERE = { modelId: 'qwen3-8b-q4km', bytes: 5_027_783_488, complete: true }   // 4.68 in GiB

const tooBig: Loom = {   // Qwen3 32B takes 38 GB; this machine's limit is 27
  ...internetPublic, id: 'LM-R4MX-64GB', name: 'Big Context Club', description: 'Long documents, read whole.',
  ownerUid: 'u-ada', ownerName: 'Ada Brandt', modelId: 'qwen3-32b-q8',
}
const requestedLoom: Loom = {
  ...internetPublic, id: 'LM-RQ5T-7NVD', name: 'Poetry Workshop', description: 'Line edits.', ownerUid: 'u-jonas', ownerName: 'Jonas Berg',
}
const memberLoom: Loom = {
  ...internetPublic, id: 'LM-MBR2-9KHW', name: 'Climbing Wall', description: 'Route notes.', ownerUid: 'u-noor', ownerName: 'Noor Haddad',
}
const unknownModel: Loom = { ...internetPublic, id: 'LM-NEW1-M0DX', name: 'Future Model Loom', modelId: 'from-a-newer-app' }
// gpt-oss 20B takes 13.6 GB.
const shortSplit: Loom = { ...splitPublic, givenTotalTenths: 50 }
const coveredSplit: Loom = { ...splitPublic, id: 'LM-C0V3-RD5P', name: 'Covered Split', givenTotalTenths: 136 }
const fullSplit: Loom = { ...splitPublic, id: 'LM-F7AS-2HRT', name: 'Full Split', cap: 2, memberCount: 2, givenTotalTenths: 50 }

const myRequest: JoinRequest = { ...requests[0], uid: 'u-mira', loomId: requestedLoom.id, displayName: 'Mira Lindqvist' }
const membership: MyLoom = { loom: memberLoom, role: 'member', model: models[0], config: null, member: null, runtime: null }
/** A membership on this machine, giving `gb`. */
const giving = (gb: number): MyLoom => ({ ...membership, member: { ...members[1], givenMemoryGB: gb, computePct: 80 } })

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
const count = () => document.querySelector('.eyebrow [aria-live]')?.textContent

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
    publish([internetPublic, tooBig, fullLoom, requestedLoom, memberLoom])
    const { user } = renderView(<Discover />, {
      looms: { mine: [membership], pending: [{ loom: requestedLoom, request: myRequest }] },
    })
    expect(screen.getByRole('heading', { level: 1, name: 'Discover' })).toBeInTheDocument()
    const listed = within(region('Public looms'))
    expect(listed.getAllByRole('article')).toHaveLength(5)
    expect(within(card('Translators’ Guild')).getByText('A full copy fits')).toBeInTheDocument()
    expect(within(card('Big Context Club')).getByText('A full copy won’t fit')).toBeInTheDocument()
    expect(within(card('Indie Game Writers')).getByText('Full')).toBeInTheDocument()
    expect(within(card('Poetry Workshop')).getByText('Request sent')).toBeInTheDocument()
    expect(within(card('Climbing Wall')).getByText('You’re a member')).toBeInTheDocument()
    expect(within(card('Indie Game Writers')).queryByRole('button')).toBeNull()
    expect(count()).toBe('5 looms')
    expect(listed.getByText('5 looms')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Join Translators’ Guild' }))
    expect(location.hash).toBe('#join-check/LM-T4GN-8RVA')
    await user.click(screen.getByRole('button', { name: 'View request to Poetry Workshop' }))
    expect(location.hash).toBe('#join-check/LM-RQ5T-7NVD')
    await user.click(screen.getByRole('button', { name: 'Why a copy of Qwen3 32B won’t fit' }))
    expect(location.hash).toBe('#join-check/LM-R4MX-64GB')
    await user.click(screen.getByRole('button', { name: 'Open Climbing Wall' }))
    expect(location.hash).toBe('#loom/LM-MBR2-9KHW')
  })

  it('has the deep hero on the all-threads art, with the eyebrow and the private note', () => {
    publish([internetPublic])
    renderView(<Discover />)
    expect(document.querySelector('.hero')).toHaveClass('hero--deep')
    expect(document.querySelector('.sheet')).toHaveClass('sheet--deep')
    expect(document.querySelector('.hero__art')?.getAttribute('src')).toContain('all')
    expect(document.querySelector('.eyebrow')).toHaveTextContent('1 loomsOwners approve each request')
    expect(screen.getByText('Private looms aren’t listed. Ask the owner for the ID.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'About public looms' })).toHaveAccessibleDescription('Internet looms. Machines join from anywhere.')
    expect(screen.getByRole('button', { name: 'About looms on this network' }))
      .toHaveAccessibleDescription('Local-network looms found nearby. They only work on this network.')
  })

  it('shows Internet · Split on split cards', () => {
    publish([internetPublic, splitPublic])
    renderView(<Discover />)
    expect(within(card('Night Owls Inference')).getByText('Internet · Split')).toBeInTheDocument()
    expect(within(card('Translators’ Guild')).getByText('Internet', { selector: '.tag' })).toBeInTheDocument()
  })

  it('search filters and updates the count "1 of 3 looms"', async () => {
    publish([internetPublic, tooBig, fullLoom])
    const { user } = renderView(<Discover />)
    expect(count()).toBe('3 looms')
    const search = screen.getByRole('searchbox', { name: 'Search looms' })

    await user.type(search, 'SOFIA')   // owner, any case
    expect(count()).toBe('1 of 3 looms')
    expect(within(region('Public looms')).getAllByRole('article')).toHaveLength(1)
    expect(within(region('Public looms')).getByText('1 looms')).toBeInTheDocument()
    expect(card('Translators’ Guild')).toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'lore checks')   // description
    expect(count()).toBe('1 of 3 looms')
    expect(card('Indie Game Writers')).toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'qwen3')   // model name: all three match
    expect(count()).toBe('3 looms')

    await user.clear(search)
    await user.type(search, 'nothing like this')
    expect(count()).toBe('0 of 3 looms')
    expect(within(region('Public looms')).getByText('No looms match.')).toBeInTheDocument()
  })

  it('filter "Only looms that still need memory" keeps split with a free seat and short', async () => {
    publish([internetPublic, shortSplit, coveredSplit, fullSplit])
    const { user } = renderView(<Discover />)
    const only = screen.getByRole('checkbox', { name: 'Only looms that still need memory' })
    expect(only).not.toBeChecked()
    expect(within(region('Public looms')).getAllByRole('article')).toHaveLength(4)

    await user.click(only)
    expect(only).toBeChecked()
    expect(within(region('Public looms')).getAllByRole('article')).toHaveLength(1)
    expect(card('Night Owls Inference')).toBeInTheDocument()   // copies, covered and full all go
    expect(count()).toBe('1 of 4 looms')

    await user.click(only)
    expect(count()).toBe('4 looms')
  })

  it('?need=1 starts it on', () => {
    publish([internetPublic, shortSplit, coveredSplit])
    renderView(<Discover />, { hash: '#discover?need=1' })
    expect(screen.getByRole('checkbox', { name: 'Only looms that still need memory' })).toBeChecked()
    expect(screen.queryByRole('heading', { level: 3, name: 'Covered Split' })).toBeNull()
    expect(card('Night Owls Inference')).toBeInTheDocument()
    expect(count()).toBe('1 of 3 looms')
  })

  it('the old ?qualify=1 no longer turns a filter on', () => {
    publish([internetPublic, shortSplit])
    renderView(<Discover />, { hash: '#discover?qualify=1' })
    expect(screen.getByRole('checkbox', { name: 'Only looms that still need memory' })).not.toBeChecked()
    expect(count()).toBe('2 looms')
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
    expect(within(card('Kreuzberg Flatshare')).getByText('You have 27 GB free')).toBeInTheDocument()
    expect(within(card('Kreuzberg Flatshare')).getByText('Local')).toBeInTheDocument()
    expect(core.calls.filter((c) => c.cmd === 'lan_scan')).toEqual([{ cmd: 'lan_scan', args: { timeoutMs: 2000 } }])
    expect(vi.mocked(getLoom).mock.calls.map(([id]) => id).sort()).toEqual([lanPublic.id, turnedPrivate.id].sort())
    expect(screen.queryByText('Office Downstairs')).toBeNull()
    expect(screen.queryByText('Gone Private')).toBeNull()
    expect(within(lan).getByText('Home-5G')).toBeInTheDocument()
    expect(within(lan).getByText('1 looms')).toBeInTheDocument()
    expect(count()).toBe('1 looms')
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

  it('no lan looms: an empty note on a ground', async () => {
    publish([internetPublic])
    renderView(<Discover />)
    const lan = region('On this network')
    expect(await within(lan).findByText('No looms on this network.')).toHaveClass('empty')
    expect(lan.querySelector('.sec-head')).toHaveClass('sec-head--on')
    // The heading after it can ride up onto the hero, so it's the one that brings a ground (`.sheet--deep .sec-head`).
    expect(region('Public looms').querySelector('.sec-head')).not.toHaveClass('sec-head--on')
    expect(within(lan).getByText('0 looms')).toBeInTheDocument()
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

  it('Speed not tested is gone', () => {
    publish([internetPublic])
    renderView(<Discover />, { machine: { speed: null, snapshot: { ...apple36, speed: null } } })
    expect(screen.queryByText('Speed not tested')).toBeNull()
    expect(within(card('Translators’ Guild')).getByText('A full copy fits')).toBeInTheDocument()
    expect(within(card('Translators’ Guild')).getByRole('button', { name: 'Join Translators’ Guild' })).toBeInTheDocument()
  })

  it('a failed speed never hides Join', () => {
    publish([internetPublic, splitPublic])
    renderView(<Discover />, { machine: { speed: null, speedError: 'Couldn’t reach the Shareloom server.', snapshot: { ...apple36, speed: null } } })
    expect(screen.getByRole('button', { name: 'Join Translators’ Guild' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Join Night Owls Inference' })).toBeInTheDocument()
  })

  it('a model already here doesn’t need its download again', () => {
    publish([internetPublic])
    renderView(<Discover />, { machine: { snapshot: { ...apple36, freeDiskGB: 0.1 } }, looms: { diskUsage: [HERE] } })
    expect(within(card('Translators’ Guild')).getByText('A full copy fits')).toBeInTheDocument()
  })

  it('too little disk says so, with Why instead of Join', async () => {
    publish([internetPublic])
    const { user } = renderView(<Discover />, { machine: { snapshot: { ...apple36, freeDiskGB: 0.1 } } })
    expect(within(card('Translators’ Guild')).getByText('Not enough disk')).toHaveClass('pill--below')
    expect(screen.queryByRole('button', { name: /^Join T/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Why Qwen3 8B won’t fit on this disk' }))
    expect(location.hash).toBe('#join-check/LM-T4GN-8RVA')
  })

  it('a split card checks the disk at the 1 GB floor', () => {
    // gpt-oss 20B is 12.1 GB; split internet also holds the layer cache for what's given, 1 GB here.
    publish([splitPublic])
    const { unmount } = renderView(<Discover />, { machine: { snapshot: { ...apple36, freeDiskGB: 13.1 } } })
    expect(within(card('Night Owls Inference')).getByText('You have 27 GB free')).toBeInTheDocument()
    unmount()
    renderView(<Discover />, { machine: { snapshot: { ...apple36, freeDiskGB: 13 } } })
    expect(within(card('Night Owls Inference')).getByText('Not enough disk')).toBeInTheDocument()
  })

  it('free memory is the limit less what this machine gives its looms', () => {
    publish([splitPublic])
    renderView(<Discover />, { looms: { mine: [giving(23.3)] } })
    expect(within(card('Night Owls Inference')).getByText('You have 3.7 GB free')).toHaveClass('pill--ok')
  })

  it('under 1 GB free the pill says so and Join stays', () => {
    publish([splitPublic])
    renderView(<Discover />, { looms: { mine: [giving(26.5)] } })
    expect(within(card('Night Owls Inference')).getByText('Less than 1 GB free')).toHaveClass('pill--full')
    expect(screen.getByRole('button', { name: 'Join Night Owls Inference' })).toBeInTheDocument()
  })

  it('shows "Checking this machine" until the machine is probed', () => {
    publish([internetPublic])
    renderView(<Discover />, { machine: { probe: null, snapshot: null } })
    expect(within(card('Translators’ Guild')).getByText('Checking this machine')).toHaveClass('pill--full')
    expect(screen.getByRole('button', { name: 'Join Translators’ Guild' })).toBeInTheDocument()
  })

  it('leaves out looms whose model isn’t in this app’s catalogue', () => {
    publish([internetPublic, unknownModel])
    renderView(<Discover />)
    expect(screen.queryByText('Future Model Loom')).toBeNull()
    expect(count()).toBe('1 looms')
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
