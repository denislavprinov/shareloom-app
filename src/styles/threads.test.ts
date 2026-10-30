import { describe, expect, it } from 'vitest'
import { evenThreads } from './threads'

/** The sRGB relative luminance of `rgb(r,g,b)`, the same formula as the mockup's `lum`. */
function relativeLuminance(rgb: string): number {
  const match = /^rgb\((\d+),(\d+),(\d+)\)$/.exec(rgb)
  if (!match) throw new Error(`not rgb(r,g,b): ${rgb}`)
  const lin = (v: number) => {
    v /= 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = match.slice(1).map(Number)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

describe('evenThreads', () => {
  it('evens every thread colour to luminance 0.15', () => {
    const root = document.createElement('div')
    for (const [k, v] of Object.entries({ p0: '#0c8a80', p1: '#2d68d8', p2: '#7650d6', p3: '#995f16', p4: '#397a25', p5: '#b54b27', p6: '#1b84a8', p7: '#6b6f1d', you: '#c92f82' }))
      root.style.setProperty(`--${k}`, v)
    evenThreads(root)
    for (const k of ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'you'])
      expect(relativeLuminance(root.style.getPropertyValue(`--${k}`))).toBeCloseTo(0.15, 2)
  })

  it('leaves non-hex values alone', () => {
    const root = document.createElement('div')
    root.style.setProperty('--p0', 'red')
    evenThreads(root)
    expect(root.style.getPropertyValue('--p0')).toBe('red')
  })
})
