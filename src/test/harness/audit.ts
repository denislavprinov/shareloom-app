// What the harness checks in a real browser, because tests load no CSS: elements overflowing their parent, Doto under
// 24 px, fonts that never loaded, broken art and the text rule (Global Constraints). It reports; it never fails a shot.
export interface Rgba { r: number; g: number; b: number; a: number }
export type TextRule = 'dark-not-white' | 'light-not-black'
export type GroundKind = 'dark' | 'light' | 'other'
interface Box { left: number; top: number; right: number; bottom: number }
interface Overflow { x: string; y: string }

export interface TextFinding { rule: TextRule; selector: string; color: string; ground: string; count: number; sample: string }
export interface OverflowFinding { selector: string; parent: string; count: number; px: number }
export interface DotoFinding { selector: string; fontSize: number; sample: string }
export interface Audit {
  scenario: string
  viewport: { width: number; height: number; pageWidth: number }   // height: 87 px short of the PNG (Chrome's --screenshot)
  overflow: OverflowFinding[]
  doto: DotoFinding[]
  fonts: { family: string; loaded: boolean }[]
  art: { src: string; naturalWidth: number }[]
  text: TextFinding[]
  textOnImageGround: number                                        // no call made on these: see the PNG
  problems: string[]                                               // errors, rejections, CSP refusals, warnings
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 }
const TOLERANCE_PX = 1
/** How far an inline box may stick out of its parent, top and bottom: .display's .94 line on Geist's 1.3 em box is .18 em. */
const INLINE_SLACK_EM = 0.25
/** The most a channel may be off pure white or black and still read as it: the sheet's ink is #0d0e12. */
const NEAR = { white: 245, black: 40 }
const LUMINANCE = { dark: 0.1, light: 0.7 }
const GENERIC = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'math', 'emoji', 'fangsong',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', '-apple-system', 'blinkmacsystemfont',
])
/** Tinted pills and chips keep their own ink, as avatars and the Stack's blocks do: the canvas draws each on its tint. */
const TINTED = '.pill, .tag, .mchip, .badge, .pillbtn, .upchip, .okchips li, .av, .sblk'
/** The top bar while it's clear over a view's hero: what shows through it is the hero, a stranger to its ancestors. */
const CLEAR_BAR = '.topbar:not(.topbar--solid)'

export function parseColor(css: string): Rgba | null {
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(css.trim())
  if (!m) return null
  const a = m[4] === undefined ? 1 : Number(m[4]) / (m[5] ? 100 : 1)
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a }
}

/** Composites layers, top first, down to the first opaque one (or white, the canvas). */
export function flatten(layers: Rgba[]): Rgba {
  const opaque = layers.findIndex((l) => l.a >= 1)
  const seen = opaque === -1 ? layers : layers.slice(0, opaque)
  const base = opaque === -1 ? WHITE : layers[opaque]
  const mix = (top: number, under: number, a: number) => Math.round(top * a + under * (1 - a))
  return seen.reduceRight<Rgba>((under, l) => ({
    r: mix(l.r, under.r, l.a), g: mix(l.g, under.g, l.a), b: mix(l.b, under.b, l.a), a: 1,
  }), base)
}

const lin = (v: number) => {
  const c = v / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const luminance = ({ r, g, b }: Rgba) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)

export function groundKind(ground: Rgba): GroundKind {
  const l = luminance(ground)
  return l < LUMINANCE.dark ? 'dark' : l > LUMINANCE.light ? 'light' : 'other'
}

/** Text on a dark ground is white, text on white or the sheet is black. A translucent colour counts as what it shows. */
export function textRule(color: Rgba, ground: Rgba): TextRule | null {
  const kind = groundKind(ground)
  const { r, g, b } = flatten([color, ground])
  if (kind === 'dark') return Math.min(r, g, b) >= NEAR.white ? null : 'dark-not-white'
  if (kind === 'light') return Math.max(r, g, b) <= NEAR.black ? null : 'light-not-black'
  return null
}

/** The first family a computed `font-family` names, unquoted; null when that one is a generic or system name. */
export function firstFamily(fontFamily: string): string | null {
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|([^,]+))/.exec(fontFamily)
  const name = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim()
  return name && !GENERIC.has(name.toLowerCase()) ? name : null
}

export const tooSmallForDoto = (family: string | null, fontSize: number): boolean =>
  family !== null && /^doto\b/i.test(family) && fontSize < 24

const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll'

/** Past the parent's edge on an axis the parent doesn't scroll. Clipped counts: that content is lost. */
export function overflowsParent(child: Box, parent: Box, overflow: Overflow): boolean {
  const past = (a: number, b: number) => a > b + TOLERANCE_PX
  const x = !scrolls(overflow.x) && (past(child.right, parent.right) || past(parent.left, child.left))
  const y = !scrolls(overflow.y) && (past(child.bottom, parent.bottom) || past(parent.top, child.top))
  return x || y
}

function excess(child: Box, parent: Box): number {
  return Math.round(Math.max(child.right - parent.right, parent.left - child.left, child.bottom - parent.bottom, parent.top - child.top))
}

function shows(el: Element): boolean {
  if (el.getClientRects().length === 0) return false
  const box = el.getBoundingClientRect()
  if (box.width <= 1 && box.height <= 1) return false   // `.sr`
  return getComputedStyle(el).visibility !== 'hidden'
}

const directText = (el: Element) =>
  [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? '').join(' ').replace(/\s+/g, ' ').trim()

function nameOf(el: Element): string {
  const classes = [...el.classList].slice(0, 2).map((c) => `.${c}`).join('')
  return `${el.tagName.toLowerCase()}${classes}`
}

const selectorOf = (el: Element) => (el.parentElement && el.parentElement !== document.body ? `${nameOf(el.parentElement)} > ${nameOf(el)}` : nameOf(el))

/** The layers behind an element, nearest first; null when an image is among them, because then the ground isn't known. */
function groundLayers(el: Element): Rgba[] | null {
  const layers: Rgba[] = []
  for (let at: Element | null = el; at; at = at.parentElement) {
    const cs = getComputedStyle(at)
    if (cs.backgroundImage && cs.backgroundImage !== 'none') return null
    const layer = parseColor(cs.backgroundColor)
    if (layer && layer.a > 0) layers.push(layer)
    if (layer?.a === 1) break
    if (at.matches(CLEAR_BAR)) return null
  }
  return layers
}

const textElements = (root: Element) => [...root.querySelectorAll('*')].filter((el) => directText(el) !== '' && shows(el))

/** Text against the rule, grouped by where it is and what it looks like. */
export function auditText(root: Element): TextFinding[] {
  const found = new Map<string, TextFinding>()
  for (const el of textElements(root)) {
    if (el.closest(TINTED)) continue
    const color = parseColor(getComputedStyle(el).color)
    const layers = groundLayers(el)
    if (!color || !layers) continue
    const ground = flatten(layers)
    const rule = textRule(color, ground)
    if (!rule) continue
    const selector = selectorOf(el)
    const shown = getComputedStyle(el).color
    const key = `${rule}|${selector}|${shown}`
    const seen = found.get(key)
    if (seen) seen.count++
    else found.set(key, { rule, selector, color: shown, ground: `rgb(${ground.r}, ${ground.g}, ${ground.b})`, count: 1, sample: directText(el).slice(0, 60) })
  }
  return [...found.values()]
}

/** Text `auditText` made no call on, because an image or gradient is behind it: check that by eye in the PNG. */
export const textOnImageGround = (root: Element): number =>
  textElements(root).filter((el) => !el.closest(TINTED) && groundLayers(el) === null).length

/**
 * The box that takes room. An inline box is as tall as the font, whatever the line-height, so under a tight line it
 * sticks out of its own block while nothing moves. Its sides still count, and so does more height than that.
 */
function layoutBox(own: Box, cs: CSSStyleDeclaration): Box {
  if (cs.display !== 'inline') return own
  const slack = (parseFloat(cs.fontSize) || 0) * INLINE_SLACK_EM
  return { left: own.left, right: own.right, top: own.top + slack, bottom: own.bottom - slack }
}

/** The nearest ancestor with a box of its own: `display: contents` has none. */
function boxParent(el: Element): Element | null {
  let at = el.parentElement
  while (at && getComputedStyle(at).display === 'contents') at = at.parentElement
  return at
}

export function auditOverflow(root: Element): OverflowFinding[] {
  const found = new Map<string, OverflowFinding>()
  for (const el of root.querySelectorAll('*')) {
    if (el.parentElement?.closest('svg') || !shows(el)) continue
    const own = getComputedStyle(el)
    if (own.position === 'absolute' || own.position === 'fixed') continue
    const parent = boxParent(el)
    if (!parent) continue
    const cs = getComputedStyle(parent)
    const box = parent.getBoundingClientRect()
    if (cs.display === 'inline' || box.width === 0 || box.height === 0) continue
    const taken = layoutBox(el.getBoundingClientRect(), own)
    if (!overflowsParent(taken, box, { x: cs.overflowX, y: cs.overflowY })) continue
    const selector = selectorOf(el)
    const px = excess(taken, box)
    const seen = found.get(selector)
    if (seen) {
      seen.count++
      seen.px = Math.max(seen.px, px)
    } else found.set(selector, { selector, parent: nameOf(parent), count: 1, px })
  }
  return [...found.values()]
}

export function auditFonts(root: Element): Audit['fonts'] {
  const families = new Set<string>()
  for (const el of textElements(root)) {
    const family = firstFamily(getComputedStyle(el).fontFamily)
    if (family) families.add(family)
  }
  // `document.fonts.check` returns true when no @font-face declares the family, so a wrong name would pass it.
  return [...families].map((family) => ({
    family,
    loaded: [...document.fonts].some((f) => f.family.replace(/["']/g, '') === family && f.status === 'loaded'),
  }))
}

export function auditDoto(root: Element): DotoFinding[] {
  return textElements(root).flatMap((el) => {
    const cs = getComputedStyle(el)
    const fontSize = parseFloat(cs.fontSize)
    return tooSmallForDoto(firstFamily(cs.fontFamily), fontSize) ? [{ selector: selectorOf(el), fontSize, sample: directText(el).slice(0, 60) }] : []
  })
}

export function runAudit(scenario: string, problems: string[]): Audit {
  const root = document.getElementById('root') ?? document.body
  return {
    scenario,
    viewport: { width: innerWidth, height: innerHeight, pageWidth: document.documentElement.scrollWidth },
    overflow: auditOverflow(root),
    doto: auditDoto(root),
    fonts: auditFonts(root),
    art: [...root.querySelectorAll('img')].map((img) => ({ src: img.currentSrc.split('/').pop() ?? '', naturalWidth: img.naturalWidth })),
    text: auditText(root),
    textOnImageGround: textOnImageGround(root),
    problems,
  }
}
