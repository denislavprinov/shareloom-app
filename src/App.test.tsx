import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import App from './App'

// Not configured: signed out at once, without loading the real Firebase app.
vi.mock('./lib/firebase', () => ({ auth: {}, isFirebaseConfigured: false }))

it('renders the wordmark', () => {
  render(<App />)
  expect(screen.getByText('Shareloom')).toBeInTheDocument()
})
