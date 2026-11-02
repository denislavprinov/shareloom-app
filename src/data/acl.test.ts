import { get, goOffline, set, update } from 'firebase/database'
import { getDoc, getDocs } from 'firebase/firestore'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { aclDrifted, mirrorAcl, reconcileAcl } from './acl'
import type { DataContext } from './context'
import { ACL_TIMEOUT_MS } from './retry'

vi.mock('firebase/database', () => ({
  child: vi.fn((parent: { path: string }, path: string) => ({ path: `${parent.path}/${path}` })),
  get: vi.fn(),
  goOffline: vi.fn(),
  goOnline: vi.fn(),
  onValue: vi.fn(),
  ref: vi.fn((_rtdb: unknown, path: string) => ({ path })),
  remove: vi.fn(),
  set: vi.fn(),
  update: vi.fn(),
}))
vi.mock('firebase/firestore', () => ({
  collection: vi.fn(),
  collectionGroup: vi.fn(),
  doc: vi.fn(),
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
}))

const LOOM = 'LM-AB12-CD34'
const never = () => new Promise<void>(() => {})
const newCtx = () => ({ db: {}, rtdb: {} }) as unknown as DataContext

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('aclDrifted', () => {
  it('is false when owner and members match', () => {
    expect(aclDrifted({ owner: 'alice', members: { alice: true, bob: true } }, 'alice', ['bob', 'alice'])).toBe(false)
  })

  it('is true when the entry is missing', () => {
    expect(aclDrifted(null, 'alice', ['alice'])).toBe(true)
  })

  it('is true when a member is missing from it', () => {
    expect(aclDrifted({ owner: 'alice', members: { alice: true } }, 'alice', ['alice', 'bob'])).toBe(true)
  })

  it('is true when it still lists someone who left', () => {
    expect(aclDrifted({ owner: 'alice', members: { alice: true, bob: true } }, 'alice', ['alice'])).toBe(true)
  })

  it('is false when another uid holds it, which only that uid can change', () => {
    expect(aclDrifted({ owner: 'bob', members: { bob: true } }, 'alice', ['alice', 'bob'])).toBe(false)
  })
})

describe('mirrorAcl', () => {
  const add = { kind: 'add', loomId: LOOM, uid: 'bob' } as const

  it('gives up on a write that never lands: one queued write, a warning, RTDB released', async () => {
    vi.mocked(set).mockImplementation(never)
    const out = mirrorAcl(add, newCtx(), [1000, 2000], 5000)
    await vi.advanceTimersByTimeAsync(3 * 5000 + 1000 + 2000)
    await expect(out).resolves.toBe(false)
    expect(set).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`/acl add for ${LOOM} failed`),
      expect.objectContaining({ message: expect.stringContaining('timed out') }),
    )
    expect(goOffline).toHaveBeenCalledTimes(1)
  })

  it('counts a write that lands after an attempt timed out', async () => {
    let land = () => {}
    vi.mocked(set).mockImplementation(() => new Promise<void>((resolve) => {
      land = resolve
    }))
    const out = mirrorAcl(add, newCtx(), [1000, 2000], 5000)
    await vi.advanceTimersByTimeAsync(5000 + 1000 + 100)
    land()
    await expect(out).resolves.toBe(true)
    expect(set).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('sends a refused write again on the next attempt', async () => {
    vi.mocked(set).mockRejectedValueOnce(new Error('PERMISSION_DENIED')).mockResolvedValue(undefined)
    const out = mirrorAcl(add, newCtx(), [1000], 5000)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(out).resolves.toBe(true)
    expect(set).toHaveBeenCalledTimes(2)
  })
})

describe('reconcileAcl', () => {
  const ownedLoom = () => {
    vi.mocked(getDocs).mockResolvedValue({ docs: [{ ref: { parent: { parent: { id: LOOM } } } }] } as never)
    vi.mocked(getDoc).mockResolvedValue({ exists: () => true, data: () => ({ ownerUid: 'alice', status: 'open' }) } as never)
  }

  it('reports a write that never lands and releases RTDB', async () => {
    ownedLoom()
    vi.mocked(get).mockResolvedValue({ val: () => null } as never)
    vi.mocked(update).mockImplementation(never)
    const out = reconcileAcl('alice', newCtx())
    await vi.advanceTimersByTimeAsync(ACL_TIMEOUT_MS)
    await expect(out).resolves.toEqual({
      checked: [LOOM], fixed: [], failed: [{ loomId: LOOM, reason: expect.stringContaining('timed out') as string }],
    })
    expect(goOffline).toHaveBeenCalledTimes(1)
  })

  it('reports a read that never answers and releases RTDB', async () => {
    ownedLoom()
    vi.mocked(get).mockImplementation(never as never)
    const out = reconcileAcl('alice', newCtx())
    await vi.advanceTimersByTimeAsync(ACL_TIMEOUT_MS)
    await expect(out).resolves.toEqual({
      checked: [LOOM], fixed: [], failed: [{ loomId: LOOM, reason: expect.stringContaining('timed out') as string }],
    })
    expect(update).not.toHaveBeenCalled()
    expect(goOffline).toHaveBeenCalledTimes(1)
  })
})
