import { FirebaseError } from 'firebase/app'

const messages: Record<string, string> = {
  'auth/invalid-credential': 'Incorrect email or password.',
  'auth/invalid-login-credentials': 'Incorrect email or password.',
  'auth/wrong-password': 'Incorrect email or password.',
  'auth/user-not-found': 'Incorrect email or password.',
  'auth/invalid-email': 'Enter a valid email address.',
  'auth/missing-password': 'Enter your password.',
  'auth/user-disabled': 'This account has been disabled. Contact support if you think that’s a mistake.',
  'auth/too-many-requests': 'Too many attempts. Wait a minute, then try again.',
  'auth/email-already-in-use': 'An account with this email already exists. Sign in instead.',
  'auth/weak-password': 'Choose a stronger password: at least 8 characters.',
  'auth/popup-blocked': 'Your browser blocked the Google window. Allow pop-ups for this site and try again.',
  'auth/account-exists-with-different-credential':
    'This email is already registered with a password. Sign in with email instead.',
  'auth/network-request-failed': 'Can’t reach the server. Check your connection and try again.',
  'auth/operation-not-allowed': 'This sign-in method isn’t enabled yet.',
  'auth/unauthorized-domain': 'Sign-in isn’t allowed from this domain yet.',
  'auth/api-key-not-valid.-please-pass-a-valid-api-key.': 'Sign-in isn’t configured yet.',
  'auth/invalid-api-key': 'Sign-in isn’t configured yet.',
  // The core's Google flow (`google_sign_in`).
  'google/timeout': 'Google sign-in timed out. Try again.',
  'google/not-configured': 'This sign-in method isn’t enabled yet.',
  'google/browser': 'Couldn’t open your browser. Try again.',
  'google/network': 'Can’t reach the server. Check your connection and try again.',
  'google/token-exchange': 'Can’t reach the server. Check your connection and try again.',
}

/** Codes that mean the user changed their mind: show nothing. */
const silent = new Set([
  'auth/popup-closed-by-user',
  'auth/cancelled-popup-request',
  'auth/user-cancelled',
  'google/cancelled',
  'google/access-denied',
])

const generic = 'Something went wrong. Please try again.'

/** The code of a Firebase error, or of the core's `IpcError` (a plain `{ code, message }`). */
function codeOf(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string')
    return (error as { code: string }).code
  if (error instanceof FirebaseError) return error.code
  return null
}

/** What to tell the person about a failed sign-in; `null` when they cancelled it. `via` names the method. */
export function authErrorMessage(error: unknown, via?: 'google'): string | null {
  const code = codeOf(error)
  if (code === null) return generic
  if (silent.has(code)) return null
  // Firebase rejected the core's Google ID token: the Desktop OAuth client isn't allowed on the project.
  if (via === 'google' && code === 'auth/invalid-credential') return 'Google sign-in isn’t set up for this app yet.'
  return messages[code] ?? generic
}
