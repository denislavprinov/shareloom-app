import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FirebaseError } from 'firebase/app'
import {
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  signInWithCredential,
  signInWithEmailAndPassword,
  type OAuthCredential,
  type User,
  type UserCredential,
} from 'firebase/auth'
import type { GoogleIdToken } from '../ipc/commands'
import { clearMocks, mockCommands } from '../ipc/mocks'
import { auth } from '../lib/firebase'
import { AuthForm } from './AuthForm'
import { SignInScreen } from './SignInScreen'

const cfg = vi.hoisted(() => ({ isFirebaseConfigured: true }))

vi.mock('firebase/auth')
vi.mock('../lib/firebase', () => ({
  auth: {},
  get isFirebaseConfigured() {
    return cfg.isFirebaseConfigured
  },
}))

const newUser = { uid: 'u1' } as User

beforeEach(() => {
  cfg.isFirebaseConfigured = true
  vi.mocked(setPersistence).mockResolvedValue(undefined)
  vi.mocked(sendEmailVerification).mockResolvedValue(undefined)
  vi.mocked(sendPasswordResetEmail).mockResolvedValue(undefined)
  vi.mocked(signInWithEmailAndPassword).mockResolvedValue({ user: newUser } as UserCredential)
  vi.mocked(createUserWithEmailAndPassword).mockResolvedValue({ user: newUser } as UserCredential)
  vi.mocked(signInWithCredential).mockResolvedValue({ user: newUser } as UserCredential)
  vi.mocked(GoogleAuthProvider.credential).mockImplementation((idToken) => ({ idToken }) as OAuthCredential)
  mockCommands()
})
afterEach(() => {
  clearMocks()
  vi.clearAllMocks()
})

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup() {
  const user = userEvent.setup()
  const { container } = render(<AuthForm />)
  const form = container.querySelector('form')!
  return {
    user,
    /** The submit button: "Sign in" and "Create account" also name a Segmented option. */
    submit: (name: string) => within(form).getByRole('button', { name }),
    email: () => screen.getByLabelText('Email'),
    password: () => screen.getByLabelText('Password'),
    google: () => screen.getByRole('button', { name: 'Continue with Google' }),
    status: () => screen.getByRole('status'),
    tab: (name: string) => within(screen.getByRole('group', { name: 'Account' })).getByRole('button', { name }),
  }
}

describe('email', () => {
  it('shows "Enter a valid email address." for "mira@"', async () => {
    const { user, email, submit, status } = setup()
    await user.type(email(), 'mira@')
    await user.click(submit('Sign in'))
    expect(status()).toHaveTextContent('Enter a valid email address.')
    expect(email()).toHaveAttribute('aria-invalid', 'true')
    expect(signInWithEmailAndPassword).not.toHaveBeenCalled()
  })

  it('create account asks for 8 characters: "Use at least 8 characters for your password."', async () => {
    const { user, tab, email, password, submit, status } = setup()
    await user.click(tab('Create account'))
    await user.type(email(), 'mira@example.com')
    await user.type(password(), 'short')
    await user.click(submit('Create account'))
    expect(status()).toHaveTextContent('Use at least 8 characters for your password.')
    expect(createUserWithEmailAndPassword).not.toHaveBeenCalled()
  })

  it('signs in with the trimmed email', async () => {
    const { user, email, password, submit } = setup()
    await user.type(email(), '  mira@example.com ')
    await user.type(password(), 'pw')
    await user.click(submit('Sign in'))
    expect(signInWithEmailAndPassword).toHaveBeenCalledWith(auth, 'mira@example.com', 'pw')
  })

  it('create account sends a verification email', async () => {
    const { user, tab, email, password, submit } = setup()
    await user.click(tab('Create account'))
    await user.type(email(), 'mira@example.com')
    await user.type(password(), 'correct horse')
    await user.click(submit('Create account'))
    expect(createUserWithEmailAndPassword).toHaveBeenCalledWith(auth, 'mira@example.com', 'correct horse')
    expect(sendEmailVerification).toHaveBeenCalledWith(newUser)
  })

  it('reset reports success for auth/user-not-found', async () => {
    vi.mocked(sendPasswordResetEmail).mockRejectedValue(new FirebaseError('auth/user-not-found', 'x'))
    const { user, email, submit, status } = setup()
    await user.click(screen.getByRole('button', { name: 'Forgot password?' }))
    await user.type(email(), 'mira@example.com')
    await user.click(submit('Send reset link'))
    expect(status()).toHaveTextContent('If an account exists for mira@example.com, a reset link is on its way.')
    expect(status().querySelector('.msg--error')).toBeNull()
  })

  it('Remember me off switches to session persistence', async () => {
    const { user } = setup()
    await user.click(screen.getByRole('checkbox', { name: 'Remember me' }))
    expect(setPersistence).toHaveBeenLastCalledWith(auth, browserSessionPersistence)
  })
})

describe('Google', () => {
  it('Continue with Google signs in with the ID token from the core', async () => {
    mockCommands({ google_sign_in: () => ({ idToken: 'tok' }) })
    const { user, google } = setup()
    await user.click(google())
    expect(GoogleAuthProvider.credential).toHaveBeenCalledWith('tok')
    expect(signInWithCredential).toHaveBeenCalled()
  })

  it('says "Finish signing in in your browser." while waiting', async () => {
    mockCommands({ google_sign_in: () => new Promise(() => {}) })
    const { user, google, status } = setup()
    await user.click(google())
    expect(status()).toHaveTextContent('Finish signing in in your browser.')
    expect(google()).toHaveAttribute('aria-busy', 'true')
    expect(google()).not.toHaveAttribute('aria-disabled')
  })

  it('a second click cancels the first silently; only the second result counts', async () => {
    const first = deferred<GoogleIdToken>()
    const second = deferred<GoogleIdToken>()
    const flows = [first, second]
    // The core rejects the open flow with google/cancelled when a new one starts.
    mockCommands({
      google_sign_in: () => {
        const next = flows.shift()!
        if (next === second) first.reject({ code: 'google/cancelled', message: 'A newer sign-in replaced this one.' })
        return next.promise
      },
    })
    const { user, google, status } = setup()
    await user.click(google())
    await user.click(google())
    await act(async () => {})
    expect(status()).toHaveTextContent('Finish signing in in your browser.')
    expect(status().querySelector('.msg--error')).toBeNull()
    expect(google()).toHaveAttribute('aria-busy', 'true')

    await act(async () => second.resolve({ idToken: 'second' }))
    await waitFor(() => expect(signInWithCredential).toHaveBeenCalledTimes(1))
    expect(GoogleAuthProvider.credential).toHaveBeenCalledTimes(1)
    expect(GoogleAuthProvider.credential).toHaveBeenCalledWith('second')
    expect(status()).toBeEmptyDOMElement()
    expect(google()).toHaveAttribute('aria-busy', 'false')
  })

  it('a timeout says "Google sign-in timed out. Try again." and re-enables the button', async () => {
    mockCommands({ google_sign_in: () => Promise.reject({ code: 'google/timeout', message: 'Timed out.' }) })
    const { user, google, status } = setup()
    await user.click(google())
    await waitFor(() => expect(status()).toHaveTextContent('Google sign-in timed out. Try again.'))
    expect(google()).toHaveAttribute('aria-busy', 'false')
    expect(google()).not.toHaveAttribute('aria-disabled')
    expect(signInWithCredential).not.toHaveBeenCalled()
  })

  it('a rejected Google token says "Google sign-in isn’t set up for this app yet."', async () => {
    mockCommands({ google_sign_in: () => ({ idToken: 'tok' }) })
    vi.mocked(signInWithCredential).mockRejectedValue(new FirebaseError('auth/invalid-credential', 'x'))
    const { user, google, status } = setup()
    await user.click(google())
    await waitFor(() => expect(status()).toHaveTextContent('Google sign-in isn’t set up for this app yet.'))
  })
})

it('shows the not-configured message when Firebase isn’t configured', () => {
  cfg.isFirebaseConfigured = false
  render(<SignInScreen />)
  expect(screen.getByText('Firebase isn’t configured. Copy .env.example to .env.local.')).toBeInTheDocument()
  expect(screen.getByRole('main', { name: 'Welcome back' })).toBeInTheDocument()
  expect(setPersistence).not.toHaveBeenCalled()
})
