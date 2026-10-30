import { expect, it } from 'vitest'
import { FirebaseError } from 'firebase/app'
import { authErrorMessage } from './errors'

const ipc = (code: string) => ({ code, message: 'from the core' })

it.each([
  [ipc('google/cancelled'), undefined, null],
  [ipc('google/access-denied'), undefined, null],
  [ipc('google/timeout'), undefined, 'Google sign-in timed out. Try again.'],
  [ipc('google/not-configured'), undefined, 'This sign-in method isn’t enabled yet.'],
  [ipc('google/browser'), undefined, 'Couldn’t open your browser. Try again.'],
  [ipc('google/network'), undefined, 'Can’t reach the server. Check your connection and try again.'],
  [ipc('google/token-exchange'), undefined, 'Can’t reach the server. Check your connection and try again.'],
  [new FirebaseError('auth/invalid-credential', 'x'), 'google', 'Google sign-in isn’t set up for this app yet.'],
] as const)('%#: authErrorMessage(%j, %s) = %j', (error, via, message) => {
  expect(authErrorMessage(error, via)).toBe(message)
})

it('keeps the website map for email sign-in', () => {
  expect(authErrorMessage(new FirebaseError('auth/invalid-credential', 'x'))).toBe('Incorrect email or password.')
  expect(authErrorMessage(new FirebaseError('auth/popup-closed-by-user', 'x'))).toBeNull()
  expect(authErrorMessage(new FirebaseError('auth/internal-error', 'x'))).toBe('Something went wrong. Please try again.')
})

it('an unknown core error or a non-error gets the generic message', () => {
  expect(authErrorMessage(ipc('error'))).toBe('Something went wrong. Please try again.')
  expect(authErrorMessage(new Error('boom'))).toBe('Something went wrong. Please try again.')
  expect(authErrorMessage('boom')).toBe('Something went wrong. Please try again.')
})
