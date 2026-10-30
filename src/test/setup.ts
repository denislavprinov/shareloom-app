// src/test/setup.ts
import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

afterEach(cleanup)

globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
Object.assign(document, { fonts: { ready: Promise.resolve() } })
Object.assign(window, { matchMedia: (query: string) => ({ matches: false, media: query }) })
