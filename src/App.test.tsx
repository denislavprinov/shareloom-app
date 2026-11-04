import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import App from './App'

const cfg = vi.hoisted(() => ({ isFirebaseConfigured: false }))

// Not configured: signed out at once, without loading the real Firebase app. Configured: `onAuthStateChanged` is a
// mock that never answers, so the app stays on the session restore.
vi.mock('firebase/auth')
vi.mock('./lib/firebase', () => ({
  auth: {},
  get isFirebaseConfigured() {
    return cfg.isFirebaseConfigured
  },
}))

beforeEach(() => {
  cfg.isFirebaseConfigured = false
})

it('renders the wordmark', () => {
  render(<App />)
  expect(screen.getByText('Shareloom')).toBeInTheDocument()
})

it('renders sign-in directly in .app', () => {
  const { container } = render(<App />)
  const root = container.querySelector('.app')
  // `.signin` has `flex: 1`: it needs `.app`'s own box, so no `display: contents` here.
  expect(root).not.toHaveAttribute('style')
  expect(root?.firstElementChild).toHaveClass('signin')
})

it('stays blank in .app while the session restores, so the form never flashes', () => {
  cfg.isFirebaseConfigured = true
  const { container } = render(<App />)
  expect(container.querySelector('.app')).not.toHaveAttribute('style')
  // The art's navy ground, with nothing on it: what the form appears on, or what the shell replaces.
  expect(container.querySelector('.app > .signin')).toBeEmptyDOMElement()
  expect(screen.queryByRole('main')).toBeNull()
  expect(screen.queryByText('Shareloom')).toBeNull()
})
