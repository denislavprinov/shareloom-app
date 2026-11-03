import { afterEach, describe, expect, it, vi } from 'vitest'
import { auditDoto, auditFonts, auditOverflow, auditText, firstFamily, flatten, groundKind, overflowsParent, parseColor, textOnImageGround, textRule, tooSmallForDoto } from './audit'

describe('parseColor', () => {
  it.each([
    ['rgb(13, 14, 18)', { r: 13, g: 14, b: 18, a: 1 }],
    ['rgba(255, 255, 255, 0.5)', { r: 255, g: 255, b: 255, a: 0.5 }],
    ['rgb(1 2 3 / 0.25)', { r: 1, g: 2, b: 3, a: 0.25 }],
    ['rgba(0, 0, 0, 0)', { r: 0, g: 0, b: 0, a: 0 }],
  ])('reads %s', (css, want) => expect(parseColor(css)).toEqual(want))

  it('answers null for anything that is not rgb()', () => {
    expect(parseColor('transparent')).toBeNull()
    expect(parseColor('oklch(0.5 0.1 200)')).toBeNull()
  })
})

describe('flatten', () => {
  it('composites layers top first over white', () => {
    expect(flatten([{ r: 0, g: 0, b: 0, a: 0.5 }])).toEqual({ r: 128, g: 128, b: 128, a: 1 })
  })

  it('stops at the first opaque layer', () => {
    const night = { r: 6, g: 7, b: 11, a: 1 }
    expect(flatten([{ r: 255, g: 255, b: 255, a: 0 }, night, { r: 255, g: 0, b: 0, a: 1 }])).toEqual(night)
  })
})

describe('groundKind', () => {
  it.each([
    [{ r: 6, g: 7, b: 11, a: 1 }, 'dark'],       // Night
    [{ r: 15, g: 17, b: 23, a: 1 }, 'dark'],     // Night 2
    [{ r: 255, g: 255, b: 255, a: 1 }, 'light'], // Card
    [{ r: 244, g: 243, b: 239, a: 1 }, 'light'], // Sheet
    [{ r: 128, g: 128, b: 128, a: 1 }, 'other'],
  ] as const)('%o is %s', (c, want) => expect(groundKind(c)).toBe(want))
})

describe('textRule', () => {
  const white = { r: 255, g: 255, b: 255, a: 1 }
  const night = { r: 6, g: 7, b: 11, a: 1 }
  const ink = { r: 13, g: 14, b: 18, a: 1 }

  it('passes white on dark and ink on white', () => {
    expect(textRule(white, night)).toBeNull()
    expect(textRule(ink, white)).toBeNull()
  })

  it('flags grey on dark, translucent white included', () => {
    expect(textRule({ r: 150, g: 150, b: 150, a: 1 }, night)).toBe('dark-not-white')
    expect(textRule({ r: 255, g: 255, b: 255, a: 0.6 }, night)).toBe('dark-not-white')
  })

  it('flags grey and status colour on white', () => {
    expect(textRule({ r: 85, g: 87, b: 94, a: 1 }, white)).toBe('light-not-black')
    expect(textRule({ r: 229, g: 53, b: 43, a: 1 }, white)).toBe('light-not-black')
  })

  it('leaves a mid-tone ground alone', () => {
    expect(textRule({ r: 150, g: 150, b: 150, a: 1 }, { r: 128, g: 128, b: 128, a: 1 })).toBeNull()
  })
})

describe('firstFamily', () => {
  it('reads the first family, unquoted', () => {
    expect(firstFamily('Outfit, system-ui, sans-serif')).toBe('Outfit')
    expect(firstFamily('"Geist Variable", ui-sans-serif')).toBe('Geist Variable')
    expect(firstFamily("'Doto', monospace")).toBe('Doto')
  })

  it('answers null when the first family is generic', () => {
    expect(firstFamily('system-ui, sans-serif')).toBeNull()
    expect(firstFamily('ui-monospace, "SF Mono", Menlo')).toBeNull()
    expect(firstFamily('monospace')).toBeNull()
    expect(firstFamily('-apple-system, sans-serif')).toBeNull()
  })
})

describe('tooSmallForDoto', () => {
  it('holds Doto to 24 px and up, any face name', () => {
    expect(tooSmallForDoto('Doto', 23.5)).toBe(true)
    expect(tooSmallForDoto('Doto Variable', 12)).toBe(true)
    expect(tooSmallForDoto('Doto', 24)).toBe(false)
    expect(tooSmallForDoto('Outfit', 12)).toBe(false)
    expect(tooSmallForDoto(null, 12)).toBe(false)
  })
})

describe('overflowsParent', () => {
  const parent = { left: 0, top: 0, right: 100, bottom: 100 }
  const visible = { x: 'visible', y: 'visible' }

  it('allows a box inside the parent, and a pixel of rounding', () => {
    expect(overflowsParent({ left: 10, top: 10, right: 90, bottom: 90 }, parent, visible)).toBe(false)
    expect(overflowsParent({ left: -1, top: 0, right: 101, bottom: 100 }, parent, visible)).toBe(false)
  })

  it.each([
    ['right', { left: 0, top: 0, right: 110, bottom: 50 }],
    ['left', { left: -10, top: 0, right: 50, bottom: 50 }],
    ['bottom', { left: 0, top: 0, right: 50, bottom: 110 }],
    ['top', { left: 0, top: -10, right: 50, bottom: 50 }],
  ])('flags a box past the %s edge', (_edge, box) => expect(overflowsParent(box, parent, visible)).toBe(true))

  it('counts a clipped box: the content is lost', () => {
    expect(overflowsParent({ left: 0, top: 0, right: 110, bottom: 50 }, parent, { x: 'hidden', y: 'hidden' })).toBe(true)
  })

  it('skips only the axis the parent scrolls', () => {
    expect(overflowsParent({ left: 0, top: 0, right: 50, bottom: 400 }, parent, { x: 'visible', y: 'auto' })).toBe(false)
    expect(overflowsParent({ left: 0, top: 0, right: 400, bottom: 50 }, parent, { x: 'scroll', y: 'visible' })).toBe(false)
    expect(overflowsParent({ left: 0, top: 0, right: 400, bottom: 50 }, parent, { x: 'visible', y: 'auto' })).toBe(true)
  })
})

// jsdom lays nothing out, so every element would read as hidden without a box.
const withBoxes = () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 20 } as DOMRect)
  return vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
}
// Assigned, not spied: `vi.spyOn` on an instance hands back the prototype's spy, and every element would get this box.
const boxOf = (el: Element, b: Partial<DOMRect>) => Object.assign(el, { getBoundingClientRect: () => b })
const sized = (el: Element, width: number, height: number) => boxOf(el, { width, height })

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('auditText', () => {
  it('groups grey text by where it is and what it looks like', () => {
    withBoxes()
    document.body.innerHTML = `
      <main style="background-color: rgb(255, 255, 255)">
        <p class="hint" style="color: rgb(90, 90, 90)">One</p>
        <p class="hint" style="color: rgb(90, 90, 90)">Two</p>
        <p style="color: rgb(13, 14, 18)">Black is fine</p>
      </main>`
    const found = auditText(document.body)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ rule: 'light-not-black', selector: 'main > p.hint', count: 2, sample: 'One' })
  })

  it('reads the ground through a translucent layer', () => {
    withBoxes()
    document.body.innerHTML = `
      <main style="background-color: rgb(6, 7, 11)">
        <div style="background-color: rgba(255, 255, 255, 0.05)"><p style="color: rgb(150, 150, 150)">Grey</p></div>
      </main>`
    expect(auditText(document.body)[0]).toMatchObject({ rule: 'dark-not-white' })
  })

  it('lets a tinted pill keep its ink, and text inside one', () => {
    withBoxes()
    document.body.innerHTML = `
      <main style="background-color: rgb(255, 255, 255)">
        <span class="pill pill--ok" style="color: rgb(20, 90, 60)"><b style="color: rgb(20, 90, 60)">Serving</b></span>
        <span class="mchip" style="color: rgb(90, 90, 90)">Qwen3 8B</span>
        <span class="av av--3" style="color: rgb(97, 40, 168)">LF</span>
        <div class="sblk sblk--a" style="color: rgb(47, 54, 168)"><div class="sblk__top"><span>Marcus</span></div></div>
      </main>`
    expect(auditText(document.body)).toEqual([])
  })

  it('skips what nobody sees: no box, or a visually hidden 1 px one', () => {
    const rects = withBoxes()
    rects.mockReturnValue([] as unknown as DOMRectList)
    document.body.innerHTML = `<main style="background-color: rgb(255, 255, 255)"><p style="color: rgb(90, 90, 90)">Hidden</p></main>`
    expect(auditText(document.body)).toEqual([])

    rects.mockReturnValue([{}] as unknown as DOMRectList)
    sized(document.querySelector('p')!, 1, 1)
    expect(auditText(document.body)).toEqual([])
  })

  it('makes no call over art: an image behind the text hides the ground', () => {
    withBoxes()
    document.body.innerHTML = `
      <main style="background-color: rgb(255, 255, 255)">
        <div style="background-image: url(a.jpg)"><p style="color: rgb(90, 90, 90)">Over art</p></div>
      </main>`
    expect(auditText(document.body)).toEqual([])
  })

  it('makes no call on the clear bar: the hero behind it is not an ancestor', () => {
    withBoxes()
    document.body.innerHTML = `
      <div class="shell app" style="background-color: rgb(244, 243, 239)">
        <header class="topbar"><a style="color: rgb(255, 255, 255)">Discover</a></header>
      </div>`
    expect(auditText(document.body)).toEqual([])
    expect(textOnImageGround(document.body)).toBe(1)
  })

  it('judges the bar once it is solid', () => {
    withBoxes()
    document.body.innerHTML = `
      <div class="shell app" style="background-color: rgb(244, 243, 239)">
        <header class="topbar topbar--solid" style="background-color: rgb(6, 7, 11)"><a style="color: rgb(150, 150, 150)">Grey</a></header>
      </div>`
    expect(auditText(document.body)[0]).toMatchObject({ rule: 'dark-not-white' })
  })

  it('counts the text it made no call on, so the gap shows', () => {
    withBoxes()
    document.body.innerHTML = `
      <main style="background-color: rgb(255, 255, 255)">
        <div style="background-image: linear-gradient(red, blue)"><p>One</p><p>Two</p><span class="pill">Tinted</span></div>
        <p>Judged</p>
      </main>`
    expect(textOnImageGround(document.body)).toBe(2)
  })
})

describe('auditFonts', () => {
  const realFonts = document.fonts
  afterEach(() => {
    Object.assign(document, { fonts: realFonts })
  })
  const facesAre = (...faces: { family: string; status: string }[]) => Object.assign(document, { fonts: faces })

  it('asks for a loaded face of each family first named on text', () => {
    withBoxes()
    facesAre({ family: '"Geist Variable"', status: 'loaded' }, { family: 'Outfit', status: 'unloaded' })
    document.body.innerHTML = `
      <p style="font-family: 'Geist Variable', system-ui">Loaded, the face name quoted</p>
      <p style="font-family: Outfit, sans-serif">Declared, never loaded</p>
      <p style="font-family: 'No Such Family', sans-serif">Declared nowhere</p>
      <p style="font-family: ui-monospace, Menlo">Generic</p>`
    expect(auditFonts(document.body)).toEqual([
      { family: 'Geist Variable', loaded: true },
      { family: 'Outfit', loaded: false },
      { family: 'No Such Family', loaded: false },
    ])
  })

  it('ignores a family only an empty element names: nothing asked for it, so its face stays unloaded', () => {
    withBoxes()
    facesAre()
    document.body.innerHTML = '<div style="font-family: Doto"></div>'
    expect(auditFonts(document.body)).toEqual([])
  })
})

describe('auditDoto', () => {
  it('lists Doto text under 24 px', () => {
    withBoxes()
    document.body.innerHTML = `
      <main>
        <b class="dn" style="font-family: Doto; font-size: 18px">42</b>
        <b class="dn" style="font-family: Doto; font-size: 24px">Fine</b>
        <b style="font-family: Outfit; font-size: 18px">Other</b>
      </main>`
    expect(auditDoto(document.body)).toEqual([{ selector: 'main > b.dn', fontSize: 18, sample: '42' }])
  })
})

describe('auditOverflow', () => {
  const box = (left: number, top: number, right: number, bottom: number) =>
    ({ left, top, right, bottom, width: right - left, height: bottom - top }) as DOMRect
  const INSIDE = box(0, 0, 100, 100)
  const PAST = box(0, 0, 140, 100)

  /** A parent with one child; the child is past the parent's right edge unless told otherwise. */
  function nest(parentStyle: string, childStyle = '', child = PAST) {
    withBoxes()
    document.body.innerHTML = `<div class="p" style="${parentStyle}"><span class="c" style="${childStyle}">x</span></div>`
    boxOf(document.querySelector('.p')!, INSIDE)
    boxOf(document.querySelector('.c')!, child)
  }

  it('reports the child, its parent and by how much', () => {
    nest('')
    expect(auditOverflow(document.body)).toEqual([{ selector: 'div.p > span.c', parent: 'div.p', count: 1, px: 40 }])
  })

  it('groups repeats and keeps the worst', () => {
    withBoxes()
    document.body.innerHTML = '<div class="p"><span class="c">a</span><span class="c">b</span></div>'
    boxOf(document.querySelector('.p')!, INSIDE)
    const [a, b] = document.querySelectorAll('.c')
    boxOf(a, box(0, 0, 110, 50))
    boxOf(b, PAST)
    expect(auditOverflow(document.body)).toEqual([{ selector: 'div.p > span.c', parent: 'div.p', count: 2, px: 40 }])
  })

  it.each(['position: absolute', 'position: fixed'])('leaves %s alone: art and thumbs sit outside on purpose', (style) => {
    nest('', style)
    expect(auditOverflow(document.body)).toEqual([])
  })

  describe('an inline box is as tall as the font, whatever the line-height', () => {
    // What `.display` measured in Chrome: 87 px type on a .94 line sticks out 16 px at the top and the bottom.
    it('lets it stick out of a tight line: the lines take their room, not the box', () => {
      nest('', 'font-size: 80px', box(0, -16, 100, 116))
      expect(auditOverflow(document.body)).toEqual([])
    })

    it('still reports it past a quarter of its font: that is more lines than the parent holds', () => {
      nest('', 'font-size: 80px', box(0, -30, 100, 130))
      expect(auditOverflow(document.body)).toEqual([{ selector: 'div.p > span.c', parent: 'div.p', count: 1, px: 10 }])
    })

    it('still reports it past the side, however big the font', () => {
      nest('', 'font-size: 80px')
      expect(auditOverflow(document.body)).toEqual([{ selector: 'div.p > span.c', parent: 'div.p', count: 1, px: 40 }])
    })

    it('holds a block to its parent: its box is its lines', () => {
      nest('', 'display: block; font-size: 80px', box(0, -16, 100, 116))
      expect(auditOverflow(document.body)).toEqual([{ selector: 'div.p > span.c', parent: 'div.p', count: 1, px: 16 }])
    })
  })

  it('leaves a parent that scrolls that way alone', () => {
    nest('overflow-x: auto')
    expect(auditOverflow(document.body)).toEqual([])
  })

  it('skips a parent with no box to measure against', () => {
    nest('')
    boxOf(document.querySelector('.p')!, box(0, 0, 0, 0))
    expect(auditOverflow(document.body)).toEqual([])
  })

  it('measures through display: contents, against the nearest real box', () => {
    withBoxes()
    document.body.innerHTML = '<div class="p"><div class="skip" style="display: contents"><span class="c">x</span></div></div>'
    boxOf(document.querySelector('.p')!, INSIDE)
    boxOf(document.querySelector('.skip')!, box(0, 0, 0, 0))
    boxOf(document.querySelector('.c')!, PAST)
    expect(auditOverflow(document.body)).toEqual([{ selector: 'div.skip > span.c', parent: 'div.p', count: 1, px: 40 }])
  })

  it('skips what is drawn inside an svg', () => {
    withBoxes()
    document.body.innerHTML = '<div class="p"><svg style="display: block"><path class="c"></path></svg></div>'
    boxOf(document.querySelector('.p')!, INSIDE)
    boxOf(document.querySelector('svg')!, INSIDE)
    boxOf(document.querySelector('.c')!, PAST)
    expect(auditOverflow(document.body)).toEqual([])
  })
})
