import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error: a plain .mjs script, as in scripts/release; tsconfig.node.json has no allowJs.
import { chromeArgs, parseArgs, pngName, readAudit, scenarioUrl } from './shoot.mjs'

describe('parseArgs', () => {
  it('takes the scenario and --out, with the default size', () => {
    expect(parseArgs(['Discover', '--out', '/tmp/a'])).toEqual({ scenario: 'Discover', size: '1180x820', width: 1180, height: 820, out: '/tmp/a' })
  })

  it('takes --size in either order', () => {
    expect(parseArgs(['--size', '900x600', '--out', '/tmp/a', 'Create-copies'])).toMatchObject({ scenario: 'Create-copies', width: 900, height: 600, size: '900x600' })
  })

  it.each([
    ['no scenario', ['--out', '/tmp/a'], /scenario/],
    ['no --out', ['Discover'], /--out/],
    ['--out without a value', ['Discover', '--out'], /--out/],
    ['a size without an x', ['Discover', '--out', '/tmp/a', '--size', '1180,820'], /--size/],
    ['an unknown option', ['Discover', '--out', '/tmp/a', '--nope'], /--nope/],
    ['two scenarios', ['Discover', 'Create', '--out', '/tmp/a'], /Create/],
  ])('refuses %s', (_what, argv, message) => expect(() => parseArgs(argv)).toThrow(message))
})

it('names the PNG <scenario>-<size>.png', () => {
  expect(pngName('Discover-no-lan', '1180x820')).toBe('Discover-no-lan-1180x820.png')
})

it('loads localhost, not 127.0.0.1: preview listens on [::1] here', () => {
  expect(scenarioUrl('Discover-no-lan')).toBe('http://localhost:1421/?s=Discover-no-lan')
})

describe('chromeArgs', () => {
  const args = chromeArgs({ out: '/tmp/a', width: 1180, height: 820 })

  // `--window-size=1180x820` lays the page out at 756x469 at load, though the PNG still comes out 1180x820.
  it('writes the window size with a comma', () => expect(args).toContain('--window-size=1180,820'))

  it('runs headless on a profile inside --out, with a virtual time budget', () => {
    expect(args).toEqual(expect.arrayContaining(['--headless=new', '--user-data-dir=/tmp/a/chrome', '--hide-scrollbars', '--virtual-time-budget=4000']))
  })
})

describe('readAudit', () => {
  it('decodes what --dump-dom escaped', () => {
    const html = '<html><body><div id="root"></div><pre id="audit" hidden="">{"sample":"Tom &amp; Jo &lt;3 &gt;"}</pre></body></html>'
    expect(readAudit(html)).toEqual({ sample: 'Tom & Jo <3 >' })
  })

  it('decodes &amp; last, so an escaped entity stays literal', () => {
    expect(readAudit('<pre id="audit">{"s":"&amp;lt;"}</pre>')).toEqual({ s: '&lt;' })
  })

  it('says so when the page never filled it', () => {
    expect(() => readAudit('<pre id="audit" hidden=""></pre>')).toThrow(/never filled/)
    expect(() => readAudit('<html></html>')).toThrow(/never filled/)
  })
})

it('harness/index.html carries the app’s CSP word for word', () => {
  const conf = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'))
  const html = readFileSync('harness/index.html', 'utf8')
  expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${conf.app.security.csp}" />`)
})
