import { Logo } from '../components/Logo'
import { isFirebaseConfigured } from '../lib/firebase'
import { AuthForm } from './AuthForm'

/** Signed out: the wordmark above the sign-in panel. */
export function SignInScreen() {
  return (
    <div className="signin-page">
      <Logo />
      <main className="signin glass" aria-labelledby="signin-title">
        <AuthForm />
        {!isFirebaseConfigured && (
          <p className="signin__foot signin__dev">Firebase isn’t configured. Copy .env.example to .env.local.</p>
        )}
        <div className="spectrum" aria-hidden="true" />
      </main>
    </div>
  )
}
