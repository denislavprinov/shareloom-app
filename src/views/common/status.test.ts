import { describe, expect, it } from 'vitest'
import type { LoomDoc, Presence, RuntimeStatus } from '../../data/types'
import { WAITS_FOR_ROOM, memberStatus, myStatus } from './status'

type Runtime = RuntimeStatus['looms'][number]

const runtime = (patch: Partial<Runtime>): Runtime => ({
  loomId: 'LM-7K3Q-92XD', state: 'idle', load: 0, layers: null, isHead: false, error: null,
  usage: { day: '2026-10-31', requestsServed: 0, tokensServed: 0, requestsMade: 0 }, ...patch,
})
const mine = (patch: Partial<Parameters<typeof myStatus>[0]>) => myStatus({
  loom: { network: 'internet', layout: 'copies' }, runtime: null, paused: false, progress: null, sizeGB: 20, layerCount: 62,
  memberCount: 3, cap: 10, sharePct: null, ...patch,
})
const presence = (patch: Partial<Presence>): Presence => ({
  uid: 'u1', state: 'serving', load: 0, givenMemoryGB: 12, layers: null, nodeAddr: null, lastSeen: 0, ...patch,
})

describe('myStatus', () => {
  it('paused config wins over runtime', () => {
    expect(mine({ paused: true, runtime: runtime({ state: 'serving' }) })).toEqual({ kind: 'paused', label: 'Paused', sub: '', progress: null })
  })

  it('downloading shows "Downloading 62%" and "12.4 of 20 GB"', () => {
    expect(mine({ runtime: runtime({ state: 'downloading' }), progress: { bytes: 12.4e9, total: 20e9 } }))
      .toEqual({ kind: 'downloading', label: 'Downloading 62%', sub: '12.4 of 20 GB', progress: 62 })
    expect(mine({ runtime: runtime({ state: 'downloading' }) }))
      .toEqual({ kind: 'downloading', label: 'Downloading 0%', sub: '0 of 20 GB', progress: 0 })
  })

  it('serving internet shows share; lan shows layers and head', () => {
    expect(mine({ runtime: runtime({ state: 'serving' }), sharePct: 34 }))
      .toEqual({ kind: 'serving', label: 'Serving', sub: 'Full copy · 34% of requests', progress: null })
    expect(mine({ loom: { network: 'lan', layout: 'split' }, runtime: runtime({ state: 'serving', layers: [0, 7] }) }).sub).toBe('layers 0–7 of 62')
    expect(mine({ loom: { network: 'lan', layout: 'split' }, runtime: runtime({ state: 'serving', layers: [0, 7], isHead: true }) }).sub).toBe('layers 0–7 of 62 · head')
  })

  it('idle lan shows "3 of 10 joined"', () => {
    expect(mine({ loom: { network: 'lan', layout: 'split' }, runtime: runtime({ state: 'idle' }) })).toEqual({ kind: 'waiting', label: 'Idle', sub: '3 of 10 joined', progress: null })
    expect(mine({ loom: { network: 'lan', layout: 'split' } })).toMatchObject({ kind: 'waiting', label: 'Idle', sub: '3 of 10 joined' })
    expect(mine({ runtime: runtime({ state: 'idle' }) })).toMatchObject({ kind: 'waiting', label: 'Idle', sub: '' })
  })

  it('idle shows the core reason for every loom, else the lan join count', () => {
    expect(mine({ runtime: runtime({ state: 'idle', error: 'Standing by' }) })).toMatchObject({ kind: 'waiting', label: 'Idle', sub: 'Standing by' })
    expect(mine({ loom: { network: 'lan', layout: 'split' }, runtime: runtime({ state: 'idle', error: 'Waiting for a head' }) }).sub).toBe('Waiting for a head')
    expect(mine({ loom: { network: 'lan', layout: 'split' }, runtime: runtime({ state: 'idle' }) }).sub).toBe('3 of 10 joined')
  })

  it('split internet serving shows layers and head, not Full copy', () => {
    expect(mine({ loom: { network: 'internet', layout: 'split' }, runtime: runtime({ state: 'serving', layers: [0, 7], isHead: true }) }).sub).toBe('layers 0–7 of 62 · head')
  })

  it('waits-for-room reads as waiting', () => {
    expect(WAITS_FOR_ROOM).toBe('This loom waits until you pause one')
    expect(mine({ runtime: runtime({ state: 'paused', error: WAITS_FOR_ROOM }) }))
      .toEqual({ kind: 'waiting', label: 'Waiting', sub: 'This loom waits until you pause one', progress: null })
    expect(mine({ runtime: runtime({ state: 'paused', error: 'On battery' }) }))
      .toEqual({ kind: 'paused', label: 'Paused', sub: 'On battery', progress: null })
    expect(mine({ paused: true, runtime: runtime({ state: 'paused', error: WAITS_FOR_ROOM }) })).toMatchObject({ kind: 'paused', label: 'Paused' })
  })

  it('loading and error', () => {
    expect(mine({ runtime: runtime({ state: 'loading' }) })).toMatchObject({ kind: 'loading', label: 'Loading' })
    expect(mine({ runtime: runtime({ state: 'error', error: 'Model file is damaged' }) }))
      .toEqual({ kind: 'error', label: 'Error', sub: 'Model file is damaged', progress: null })
  })
})

describe('memberStatus', () => {
  const member = (p: Presence | undefined, loom: Pick<LoomDoc, 'network' | 'layout'> = { network: 'internet', layout: 'copies' }, sharePct: number | null = null) =>
    memberStatus({ loom, presence: p, known: true, layerCount: 62, sharePct, short: null })

  it('member without presence is Offline', () => {
    expect(member(undefined)).toEqual({ kind: 'offline', label: 'Offline', sub: '', progress: null })
  })

  it('is Unknown while presence can’t be read, whatever was last seen', () => {
    const unknown = { kind: 'unknown', label: 'Unknown', sub: '', progress: null }
    const loom = { network: 'internet', layout: 'copies' } as const
    expect(memberStatus({ loom, presence: undefined, known: false, layerCount: 62, sharePct: null, short: null })).toEqual(unknown)
    expect(memberStatus({ loom, presence: presence({ state: 'serving' }), known: false, layerCount: 62, sharePct: null, short: null })).toEqual(unknown)
  })

  it('maps the presence state like this machine’s, without a meter', () => {
    expect(member(presence({ state: 'serving' }), { network: 'internet', layout: 'copies' }, 20).sub).toBe('Full copy · 20% of requests')
    expect(member(presence({ state: 'serving', layers: [8, 21] }), { network: 'lan', layout: 'split' }).sub).toBe('layers 8–21 of 62')
    expect(member(presence({ state: 'downloading' }))).toEqual({ kind: 'downloading', label: 'Downloading', sub: '', progress: null })
    expect(member(presence({ state: 'loading' }))).toMatchObject({ kind: 'loading', label: 'Loading' })
    expect(member(presence({ state: 'paused' }))).toMatchObject({ kind: 'paused', label: 'Paused' })
    expect(member(presence({ state: 'idle' }))).toEqual({ kind: 'waiting', label: 'Idle', sub: '', progress: null })
  })

  it('a standby member reads Standing by', () => {
    expect(member(presence({ state: 'idle', standby: true }))).toEqual({ kind: 'waiting', label: 'Standing by', sub: '', progress: null })
    expect(member(presence({ state: 'idle' })).label).toBe('Idle')
  })

  describe('while the loom is short', () => {
    const NEEDS = 'Needs 1.2 GB more'
    const short = (p: Presence | undefined, known = true) =>
      memberStatus({ loom: { network: 'internet', layout: 'split' }, presence: p, known, layerCount: 64, sharePct: null, short: NEEDS })
    const idle = { kind: 'waiting', label: 'Idle', sub: NEEDS, progress: null }

    it('short overrides a serving presence', () => {
      expect(short(presence({ state: 'serving', layers: [0, 40] }))).toEqual(idle)
    })

    it('short overrides whatever only says the model was placed', () => {
      expect(short(presence({ state: 'loading' }))).toEqual(idle)
      expect(short(presence({ state: 'idle' }))).toEqual(idle)
      expect(short(presence({ state: 'idle', standby: true }))).toEqual(idle)
    })

    it('Unknown, Offline and Paused keep their own', () => {
      expect(short(presence({ state: 'serving' }), false)).toEqual({ kind: 'unknown', label: 'Unknown', sub: '', progress: null })
      expect(short(undefined)).toEqual({ kind: 'offline', label: 'Offline', sub: '', progress: null })
      expect(short(presence({ state: 'paused' }))).toEqual({ kind: 'paused', label: 'Paused', sub: '', progress: null })
    })

    it('a download is still a download', () => {
      expect(short(presence({ state: 'downloading' }))).toEqual({ kind: 'downloading', label: 'Downloading', sub: '', progress: null })
    })
  })
})
