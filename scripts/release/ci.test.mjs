// scripts/release/ci.test.mjs
import { expect, it } from 'vitest'
import { ciConfig, envFile, flags, manifestUrl } from './ci.mjs'

it('manifestUrl', () => { expect(manifestUrl('denislavprinov/shareloom-releases')).toBe('https://raw.githubusercontent.com/denislavprinov/shareloom-releases/main/latest.json'); expect(() => manifestUrl('nope')).toThrow() })
it('ciConfig: endpoint from the repo, updater artifacts only with a key', () => {
  expect(ciConfig({ platform: 'linux', releasesRepo: 'a/b', updaterKey: true, macSigned: false, winSign: null })).toEqual({ bundle: { createUpdaterArtifacts: true }, plugins: { updater: { endpoints: ['https://raw.githubusercontent.com/a/b/main/latest.json'] } } })
  expect(ciConfig({ platform: 'linux', releasesRepo: 'a/b', updaterKey: false, macSigned: false, winSign: null }).bundle.createUpdaterArtifacts).toBe(false)
})
it('ciConfig: unsigned macOS is ad-hoc without hardened runtime', () => expect(ciConfig({ platform: 'macos', releasesRepo: 'a/b', updaterKey: true, macSigned: false, winSign: null }).bundle.macOS).toEqual({ signingIdentity: '-', hardenedRuntime: false }))
it('ciConfig: signed macOS adds nothing for macOS', () => expect(ciConfig({ platform: 'macos', releasesRepo: 'a/b', updaterKey: true, macSigned: true, winSign: null }).bundle.macOS).toBeUndefined())
it('flags: a tag build without the updater key fails', () => expect(flags({ IS_TAG: 'true', HAS_UPDATER_KEY: 'false', HAS_RELEASES_TOKEN: 'true', RELEASES_REPO: 'a/b' }).error).toBe('Tag releases need the TAURI_SIGNING_PRIVATE_KEY secret. See docs/releasing.md.'))
it('flags: a dry run without secrets is fine', () => expect(flags({ IS_TAG: 'false', HAS_UPDATER_KEY: 'false', HAS_RELEASES_TOKEN: 'false', RELEASES_REPO: 'a/b' }).error).toBeNull())
it('envFile: required keys come from vars, defaults can be overridden, commented keys are optional', () => expect(envFile('# c\nVITE_A=\nVITE_B=x\n# VITE_C=1\n', { VITE_B: 'y' })).toEqual({ text: 'VITE_B=y\n', missing: ['VITE_A'] }))
it('ciConfig: Windows sign command from the Azure variables', () => expect(ciConfig({ platform: 'windows', releasesRepo: 'a/b', updaterKey: true, macSigned: false, winSign: { endpoint: 'https://weu.codesigning.azure.net', account: 'acct', profile: 'prof' } }).bundle.windows).toEqual({ signCommand: 'artifact-signing-cli -e https://weu.codesigning.azure.net -a acct -c prof -d Shareloom %1' }))
it('ciConfig: no sign command without Azure variables', () => expect(ciConfig({ platform: 'windows', releasesRepo: 'a/b', updaterKey: true, macSigned: false, winSign: null }).bundle.windows).toBeUndefined())
it('flags: job outputs from the secrets and the releases repo', () => expect(flags({ IS_TAG: 'true', HAS_UPDATER_KEY: 'true', HAS_RELEASES_TOKEN: 'true', HAS_MAC: 'true', HAS_WIN: 'false', RELEASES_REPO: 'denislavprinov/shareloom-releases' })).toEqual({ lines: ['updater_key=true', 'mac_signed=true', 'win_signed=false', 'releases_owner=denislavprinov', 'releases_name=shareloom-releases'], error: null }))
it('flags: anything but "true" is off', () => expect(flags({ HAS_UPDATER_KEY: '1', HAS_MAC: 'TRUE', RELEASES_REPO: 'a/b' }).lines.slice(0, 3)).toEqual(['updater_key=false', 'mac_signed=false', 'win_signed=false']))
it('flags: a tag build without RELEASES_TOKEN fails', () => expect(flags({ IS_TAG: 'true', HAS_UPDATER_KEY: 'true', HAS_RELEASES_TOKEN: 'false', RELEASES_REPO: 'a/b' }).error).toBe('Tag releases need the RELEASES_TOKEN secret. See docs/releasing.md.'))
it('flags: the updater key is checked before RELEASES_TOKEN', () => expect(flags({ IS_TAG: 'true', RELEASES_REPO: 'a/b' }).error).toBe('Tag releases need the TAURI_SIGNING_PRIVATE_KEY secret. See docs/releasing.md.'))
it('flags: an invalid RELEASES_REPO throws', () => { expect(() => flags({ RELEASES_REPO: 'a/b/c' })).toThrow('RELEASES_REPO must look like owner/name, not "a/b/c".'); expect(() => flags({})).toThrow('RELEASES_REPO must look like owner/name, not "".') })
it('envFile: a value with a line break throws', () => { expect(() => envFile('VITE_A=\n', { VITE_A: 'x\nEVIL=1' })).toThrow('VITE_A must be a single line.'); expect(() => envFile('VITE_A=\n', { VITE_A: 'x\rEVIL=1' })).toThrow('VITE_A must be a single line.') })
it('envFile: vars set an optional key, in .env.example order; prose comments are skipped', () => expect(envFile('# Firebase web app config: from the console\nVITE_A=\n# VITE_C=1\nVITE_B=x\n', { VITE_C: 'on', VITE_A: 'a' })).toEqual({ text: 'VITE_A=a\nVITE_C=on\nVITE_B=x\n', missing: [] }))
