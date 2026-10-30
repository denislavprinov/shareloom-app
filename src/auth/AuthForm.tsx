import {
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  indexedDBLocalPersistence,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
} from 'firebase/auth'
import { FirebaseError } from 'firebase/app'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { authErrorMessage } from './errors'
import { signInWithGoogle } from './google'
import { auth, isFirebaseConfigured } from '../lib/firebase'
import { Segmented, type SegmentedOption } from '../components/Segmented'

type Mode = 'signin' | 'signup' | 'reset'
type Field = 'email' | 'password'

/** What the status region shows. `n` is new for every message, so a repeated one is announced again. */
interface Message {
  text: string
  error: boolean
  n: number
}

const MIN_PASSWORD = 8

/** Reset codes reported as success, so a reset never reveals whether (or how) an account exists. */
const QUIET_RESET = new Set(['auth/user-not-found', 'auth/user-disabled'])

const copy: Record<Mode, { title: string; lede: string; submit: string }> = {
  signin: {
    title: 'Welcome back',
    lede: 'Sign in to manage your machines and looms.',
    submit: 'Sign in',
  },
  signup: {
    title: 'Create your account',
    lede: 'Lend your machine to a loom and use its model for free.',
    submit: 'Create account',
  },
  reset: {
    title: 'Reset your password',
    lede: 'Enter your email and we’ll send you a link to choose a new one.',
    submit: 'Send reset link',
  },
}

const accountOptions: SegmentedOption<Mode>[] = [
  { value: 'signin', label: 'Sign in' },
  { value: 'signup', label: 'Create account' },
]

/** The sign-in panel's contents: the Sign in / Create account switch, then the form for the mode. */
export function AuthForm() {
  const [mode, setMode] = useState<Mode>('signin')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [remember, setRemember] = useState(true)
  /**
   * An email request is in flight: the form is locked until it settles. Nothing is `disabled`,
   * though (inputs go read-only, buttons aria-disabled), so focus stays where it was.
   */
  const [submitting, setSubmitting] = useState(false)
  /**
   * A Google flow is open in the browser. Nothing is locked: another click starts a new one, and the
   * core cancels the open one.
   */
  const [googleOpen, setGoogleOpen] = useState(false)
  const [message, setMessage] = useState<Message | null>(null)
  const [invalidField, setInvalidField] = useState<Field | null>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const emailRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const switched = useRef(false)
  const messages = useRef(0)
  /** Bumped by every Google flow and mode switch; a flow's result only counts if it is still the latest. */
  const popupId = useRef(0)
  const ids = { email: useId(), password: useId(), hint: useId(), message: useId() }

  // The checkbox only shows on the sign-in tab; elsewhere (account creation) the default applies.
  const keepSignedIn = mode !== 'signin' || remember

  useEffect(() => {
    // After a mode switch, move focus to the new heading.
    if (switched.current) titleRef.current?.focus()
  }, [mode])

  useEffect(() => {
    // Set when the choice changes, so no sign-in waits on it. Session persistence lasts until the app
    // quits; hiding the window keeps it.
    if (!isFirebaseConfigured) return
    setPersistence(auth, keepSignedIn ? indexedDBLocalPersistence : browserSessionPersistence).catch(() => {})
  }, [keepSignedIn])

  function say(text: string | null, error = false) {
    setMessage(text ? { text, error, n: ++messages.current } : null)
  }

  function switchMode(next: Mode) {
    // Ignored while a request is in flight, so its result can't land under another mode.
    if (submitting || next === mode) return
    popupId.current++
    setGoogleOpen(false)
    switched.current = true
    setMode(next)
    say(null)
    setInvalidField(null)
    setPassword('')
    setShowPassword(false)
  }

  function validate(): [Field, string] | null {
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) return ['email', 'Enter a valid email address.']
    if (mode === 'reset') return null
    if (!password) return ['password', 'Enter your password.']
    if (mode === 'signup' && password.length < MIN_PASSWORD)
      return ['password', `Use at least ${MIN_PASSWORD} characters for your password.`]
    return null
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (submitting) return
    const invalid = validate()
    setInvalidField(invalid?.[0] ?? null)
    if (invalid) {
      say(invalid[1], true)
      ;(invalid[0] === 'email' ? emailRef : passwordRef).current?.focus()
      return
    }

    say(null)
    setSubmitting(true)
    try {
      const address = email.trim()
      if (mode === 'reset') {
        await sendPasswordResetEmail(auth, address).catch((err: unknown) => {
          if (!(err instanceof FirebaseError && QUIET_RESET.has(err.code))) throw err
        })
        // Same message whether or not the account exists, so emails can't be probed.
        say(`If an account exists for ${address}, a reset link is on its way.`)
      } else if (mode === 'signin') {
        await signInWithEmailAndPassword(auth, address, password)
      } else {
        const { user } = await createUserWithEmailAndPassword(auth, address, password)
        await sendEmailVerification(user).catch(() => {})
      }
    } catch (err) {
      say(authErrorMessage(err), true)
    } finally {
      setSubmitting(false)
    }
  }

  async function onGoogle() {
    if (submitting) return
    const id = ++popupId.current
    setGoogleOpen(true)
    setInvalidField(null)
    say('Finish signing in in your browser.')
    try {
      await signInWithGoogle()
      if (id === popupId.current) say(null)
    } catch (err) {
      // A cancelled flow (a newer click, or the person said no) says nothing.
      if (id === popupId.current) say(authErrorMessage(err, 'google'), true)
    } finally {
      if (id === popupId.current) setGoogleOpen(false)
    }
  }

  const { title, lede, submit } = copy[mode]
  const errorFor = (field: Field) => (message?.error && invalidField === field ? ids.message : undefined)

  return (
    <>
      <Segmented
        className="seg--inset"
        label="Account"
        value={mode === 'reset' ? 'signin' : mode}
        options={accountOptions}
        onChange={switchMode}
      />
      <div className="signin__body">
        <h2 id="signin-title" ref={titleRef} tabIndex={-1}>
          {title}
        </h2>
        <p className="lede">{lede}</p>

        <form onSubmit={onSubmit} noValidate>
          <div className="field">
            <label htmlFor={ids.email}>Email</label>
            <input
              id={ids.email}
              ref={emailRef}
              className="input"
              type="email"
              name="email"
              inputMode="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={invalidField === 'email'}
              aria-describedby={errorFor('email')}
              readOnly={submitting}
            />
          </div>

          {mode !== 'reset' && (
            <div className="field">
              <label htmlFor={ids.password}>Password</label>
              <div className="control">
                <input
                  id={ids.password}
                  ref={passwordRef}
                  className="input"
                  type={showPassword ? 'text' : 'password'}
                  name="password"
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  placeholder={mode === 'signup' ? `At least ${MIN_PASSWORD} characters` : 'Enter your password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-invalid={invalidField === 'password'}
                  aria-describedby={
                    [mode === 'signup' && ids.hint, errorFor('password')].filter(Boolean).join(' ') || undefined
                  }
                  readOnly={submitting}
                />
                <button
                  type="button"
                  className="eye"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-pressed={showPassword}
                  aria-controls={ids.password}
                >
                  {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                </button>
              </div>
              {mode === 'signup' && (
                <p className="hint" id={ids.hint}>
                  Use at least {MIN_PASSWORD} characters.
                </p>
              )}
            </div>
          )}

          {mode === 'signin' && (
            <div className="row">
              <label className="check">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                <span className="box">
                  <CheckIcon />
                </span>
                Remember me
              </label>
              <button type="button" className="link" onClick={() => switchMode('reset')}>
                Forgot password?
              </button>
            </div>
          )}

          <div className="msgs" role="status">
            {message && (
              <p key={message.n} id={ids.message} className={message.error ? 'msg msg--error' : 'msg'}>
                {message.text}
              </p>
            )}
          </div>

          <button
            className="btn btn--primary"
            type="submit"
            aria-disabled={submitting || undefined}
            aria-busy={submitting}
          >
            <span>{submit}</span>
            <span className="arrow">{submitting ? <Spinner /> : <ArrowIcon />}</span>
          </button>
          {mode !== 'reset' && (
            <>
              <div className="or">or</div>
              <button
                className="btn btn--glass"
                type="button"
                onClick={onGoogle}
                aria-disabled={submitting || undefined}
                aria-busy={googleOpen}
              >
                {googleOpen ? <Spinner /> : <GoogleIcon />}
                Continue with Google
              </button>
            </>
          )}
          {mode === 'reset' && (
            <button type="button" className="link" onClick={() => switchMode('signin')}>
              Back to sign in
            </button>
          )}
        </form>
      </div>
    </>
  )
}

function Spinner() {
  return <span className="spinner" aria-hidden="true" />
}

function ArrowIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17 17 7M8 7h9v9" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 6.2 5 8.6 9.6 3.6" />
    </svg>
  )
}

function EyeIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

function EyeOffIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6C3.9 8.4 2 12 2 12s3.6 7 10 7c1.8 0 3.4-.5 4.8-1.3M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </svg>
  )
}

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.5z" />
    </svg>
  )
}
