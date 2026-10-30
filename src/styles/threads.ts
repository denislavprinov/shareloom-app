const THREADS = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'you'] as const
const WHITE = [255, 255, 255]
const INK = [10, 24, 28]
const Y = 0.15

const lin = (v: number) => {
  v /= 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}
const lum = (c: number[]) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])
const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t)

/**
 * Evens the thread colours (`--p0` … `--p7`, `--you`) to one luminance, so no loom reads brighter
 * than another (a port of the design source's `evenThreads`). Reads each value from the element's
 * own style, then its computed style; a value that isn't a 6-digit hex is left alone.
 */
export function evenThreads(root: HTMLElement = document.documentElement): void {
  let cs: CSSStyleDeclaration | undefined
  for (const name of THREADS) {
    const prop = `--${name}`
    const hex = (root.style.getPropertyValue(prop) || (cs ??= getComputedStyle(root)).getPropertyValue(prop)).trim()
    if (!/^#[0-9a-f]{6}$/i.test(hex)) continue
    const col = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
    // Lighter colours move towards ink, darker ones out of white.
    const darker = lum(col) > Y
    let lo = 0
    let hi = 1
    for (let i = 0; i < 24; i++) {
      const t = (lo + hi) / 2
      if (lum(darker ? mix(col, INK, t) : mix(WHITE, col, t)) > Y) lo = t
      else hi = t
    }
    const out = darker ? mix(col, INK, hi) : mix(WHITE, col, hi)
    root.style.setProperty(prop, `rgb(${out.map(Math.round).join(',')})`)
  }
}
