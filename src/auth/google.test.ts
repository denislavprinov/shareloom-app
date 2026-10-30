import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GoogleAuthProvider, signInWithCredential, type OAuthCredential, type UserCredential } from 'firebase/auth'
import { clearMocks, mockCommands } from '../ipc/mocks'
import { auth } from '../lib/firebase'
import { signInWithGoogle } from './google'

vi.mock('firebase/auth')
vi.mock('../lib/firebase', () => ({ auth: {} }))

const credential = { providerId: 'google.com' } as OAuthCredential

beforeEach(() => {
  vi.mocked(GoogleAuthProvider.credential).mockReturnValue(credential)
  vi.mocked(signInWithCredential).mockResolvedValue({} as UserCredential)
})
afterEach(() => {
  clearMocks()
  vi.clearAllMocks()
})

it('signInWithGoogle passes the token through', async () => {
  mockCommands({ google_sign_in: () => ({ idToken: 'tok' }) })
  await signInWithGoogle()
  expect(GoogleAuthProvider.credential).toHaveBeenCalledWith('tok')
  expect(signInWithCredential).toHaveBeenCalledWith(auth, credential)
})

it('signInWithGoogle rejects with the IpcError on failure', async () => {
  mockCommands({ google_sign_in: () => Promise.reject({ code: 'google/timeout', message: 'Timed out.' }) })
  await expect(signInWithGoogle()).rejects.toEqual({ code: 'google/timeout', message: 'Timed out.' })
  expect(signInWithCredential).not.toHaveBeenCalled()
})
