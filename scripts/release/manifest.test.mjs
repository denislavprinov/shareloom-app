// scripts/release/manifest.test.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { checkUrls, keyId, makeLatestJson, releaseDownloadUrl } from './manifest.mjs'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__')
const read = (name) => readFileSync(join(fixtures, name), 'utf8').trim()
const assets = JSON.parse(read('assets.json')).map(({ name, size }) => ({ name, size }))
const sigs = Object.fromEntries(assets.filter((a) => a.name.endsWith('.sig')).map((a) => [a.name, read(a.name)]))
const input = {
  version: '0.3.0', tag: 'v0.3.0', repo: 'denislavprinov/shareloom-releases', notes: '- Fix', pubDate: '2026-11-12T10:00:00Z',
  assets, sigs, pubkey: read('test.key.pub'),
  buildInfo: [{ platform: 'macos', signed: true }, { platform: 'windows', signed: false }, { platform: 'linux', signed: false }],
}
/** The input without the assets whose names end with any of the suffixes. */
const without = (inp, ...suffixes) => ({ ...inp, assets: inp.assets.filter((a) => !suffixes.some((s) => a.name.endsWith(s))) })

it('builds all seven platform keys from the tag, not draft URLs', () => {
  const j = makeLatestJson(input)
  expect(Object.keys(j.platforms).sort()).toEqual(['darwin-aarch64', 'darwin-aarch64-app', 'linux-x86_64', 'linux-x86_64-appimage', 'linux-x86_64-deb', 'windows-x86_64', 'windows-x86_64-nsis'])
  expect(j.platforms['linux-x86_64-deb']).toEqual({ url: 'https://github.com/denislavprinov/shareloom-releases/releases/download/v0.3.0/Shareloom_0.3.0_amd64.deb', signature: sigs['Shareloom_0.3.0_amd64.deb.sig'] })
  expect(JSON.stringify(j)).not.toContain('untagged-')
})
it('lists downloads with sizes and signed flags', () => {
  expect(makeLatestJson(input).downloads['windows-x64']).toEqual({ name: 'Shareloom_0.3.0_x64-setup.exe', url: expect.stringContaining('/v0.3.0/Shareloom_0.3.0_x64-setup.exe'), size: 98000000, signed: false })
  expect(makeLatestJson(input).downloads['linux-x64-deb'].signed).toBe(true)
})
it('throws listing every missing asset', () => expect(() => makeLatestJson(without(input, '.deb.sig', '.dmg'))).toThrow('Missing release assets: macOS .dmg, Linux .deb.sig'))
it('throws when a platform has no build info', () => expect(() => makeLatestJson({ ...input, buildInfo: input.buildInfo.filter((b) => b.platform !== 'linux') })).toThrow('Missing build info: linux.'))
it('throws when a signature was made with another key', () => expect(() => makeLatestJson({ ...input, pubkey: read('other.key.pub') })).toThrow(/^Updater signature key [0-9A-F]{16} does not match the public key in tauri.conf.json \([0-9A-F]{16}\)\.$/))
it('rejects a pubkey that is not a minisign key', () => expect(() => keyId('REPLACE_WITH_THE_UPDATER_PUBLIC_KEY')).toThrow('Not a minisign public key or signature.'))
it('carries version, notes and pub_date', () => { const j = makeLatestJson(input); expect([j.version, j.notes, j.pub_date]).toEqual(['0.3.0', '- Fix', '2026-11-12T10:00:00Z']) })
it('encodes asset names in URLs', () => expect(releaseDownloadUrl('o/r', 'v1.0.0', 'A B.dmg')).toBe('https://github.com/o/r/releases/download/v1.0.0/A%20B.dmg'))
it('checkUrls reports non-200 URLs', async () => {
  const f = vi.fn(async (u) => new Response(null, { status: String(u).endsWith('.deb') ? 404 : 200 }))
  expect(await checkUrls(makeLatestJson(input), f)).toEqual([expect.stringMatching(/\.deb$/)])
})
it('throws when a suffix matches more than one asset', () => expect(() => makeLatestJson({ ...input, assets: [...input.assets, { name: 'Shareloom_0.3.0_aarch64 (1).dmg', size: 1 }] })).toThrow('Ambiguous release assets: macOS .dmg'))
it('throws when a .sig asset has no content', () => {
  const { 'Shareloom_0.3.0_amd64.deb.sig': _, ...rest } = sigs
  expect(() => makeLatestJson({ ...input, sigs: rest })).toThrow('Missing signature content: Shareloom_0.3.0_amd64.deb.sig')
})
it('checkUrls counts a fetch that throws as failed', async () => {
  const f = vi.fn(async (u) => { if (String(u).endsWith('.dmg')) throw new TypeError('fetch failed'); return new Response(null, { status: 200 }) })
  expect(await checkUrls(makeLatestJson(input), f)).toEqual([expect.stringMatching(/\.dmg$/)])
})
