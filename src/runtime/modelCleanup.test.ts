import { afterEach, expect, it, vi } from 'vitest'
import { doc, getDocFromServer, type DocumentSnapshot } from 'firebase/firestore'
import { confirmLeft, modelsToDelete } from './modelCleanup'

vi.mock('firebase/firestore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('firebase/firestore')>()),
  doc: vi.fn((..._path: unknown[]) => ({ path: 'member-ref' })),
  getDocFromServer: vi.fn(),
}))
vi.mock('../data/context', () => ({ dataContext: () => ({ db: { name: 'db' }, rtdb: {} }) }))

const snap = (exists: boolean) => ({ exists: () => exists }) as unknown as DocumentSnapshot
/** A FirestoreError as the SDK rejects with (its constructor is private in the typings). */
const firestoreError = (code: string, message: string) => Object.assign(new Error(message), { name: 'FirebaseError', code })

afterEach(() => {
  vi.clearAllMocks()
})

it('confirmLeft is true for not-found and permission-denied, false for unavailable', async () => {
  vi.mocked(getDocFromServer).mockResolvedValueOnce(snap(false))
  expect(await confirmLeft('LM-T4GN-8RVA', 'u-mira')).toBe(true)
  expect(doc).toHaveBeenCalledWith({ name: 'db' }, 'looms', 'LM-T4GN-8RVA', 'members', 'u-mira')
  expect(getDocFromServer).toHaveBeenCalledWith({ path: 'member-ref' })

  vi.mocked(getDocFromServer).mockRejectedValueOnce(firestoreError('permission-denied', 'Missing or insufficient permissions.'))
  expect(await confirmLeft('LM-T4GN-8RVA', 'u-mira')).toBe(true)

  vi.mocked(getDocFromServer).mockRejectedValueOnce(firestoreError('unavailable', 'Failed to get document from server.'))
  expect(await confirmLeft('LM-T4GN-8RVA', 'u-mira')).toBe(false)

  vi.mocked(getDocFromServer).mockRejectedValueOnce(new Error('network'))
  expect(await confirmLeft('LM-T4GN-8RVA', 'u-mira')).toBe(false)

  // Still a member: the doc is there.
  vi.mocked(getDocFromServer).mockResolvedValueOnce(snap(true))
  expect(await confirmLeft('LM-T4GN-8RVA', 'u-mira')).toBe(false)
})

it('modelsToDelete keeps models other looms use', () => {
  expect(modelsToDelete(
    [{ loomId: 'LM-T4GN-8RVA', modelId: 'qwen3-8b-q4km' }, { loomId: 'LM-F3BA-6PKW', modelId: 'qwen3-32b-q8' }],
    [{ modelId: 'qwen3-32b-q8' }],
  )).toEqual(['qwen3-8b-q4km'])
  expect(modelsToDelete(
    [{ loomId: 'LM-T4GN-8RVA', modelId: 'qwen3-8b-q4km' }, { loomId: 'LM-R8WD-5KTP', modelId: 'qwen3-8b-q4km' }],
    [],
  )).toEqual(['qwen3-8b-q4km'])
  expect(modelsToDelete([], [{ modelId: 'qwen3-8b-q4km' }])).toEqual([])
})
