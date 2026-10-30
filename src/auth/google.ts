import { GoogleAuthProvider, signInWithCredential } from 'firebase/auth'
import { googleSignIn } from '../ipc/commands'
import { auth } from '../lib/firebase'

/**
 * Google sign-in for the desktop app. Popups don't work in the webview, so the core runs the flow in
 * the system browser and returns Google's ID token. Rejects with the core's `IpcError` (`google/*`)
 * or with Firebase's error for the token.
 */
export async function signInWithGoogle(): Promise<void> {
  const { idToken } = await googleSignIn()
  await signInWithCredential(auth, GoogleAuthProvider.credential(idToken))
}
