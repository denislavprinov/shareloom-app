// scripts/release/version.test.mjs
import { expect, it } from 'vitest'
import { changelogSection, checkVersion, isPrerelease, setCargoVersion, shouldCommitManifest } from './version.mjs'

it('passes when everything agrees', () => expect(checkVersion({ tag: 'v0.3.0', packageVersion: '0.3.0', cargoVersion: '0.3.0', tauriVersion: '../package.json', changelog: '# Changelog\n\n## 0.3.0\n\n- Fix\n' })).toEqual([]))
it('reports each mismatch', () => expect(checkVersion({ tag: 'v0.3.1', packageVersion: '0.3.0', cargoVersion: '0.2.9', tauriVersion: '0.2.8', changelog: '' })).toEqual([
  'Tag v0.3.1 does not match package.json 0.3.0.',
  'src-tauri/Cargo.toml has 0.2.9, expected 0.3.0.',
  'src-tauri/tauri.conf.json has 0.2.8, expected 0.3.0 or "../package.json".',
  'CHANGELOG.md has no "## 0.3.0" section.',
]))
it('rejects malformed tags', () => expect(checkVersion({ tag: '0.3.0', packageVersion: '0.3.0', cargoVersion: '0.3.0', tauriVersion: '../package.json', changelog: '## 0.3.0\n' })).toEqual(['Tag 0.3.0 must look like v1.2.3 or v1.2.3-rc.1.']))
it('extracts a CHANGELOG section up to the next ## heading', () => expect(changelogSection('## 0.3.0\n\n- A\n- B\n\n## 0.2.0\n- C\n', '0.3.0')).toBe('- A\n- B'))
it('detects pre-releases', () => { expect(isPrerelease('0.3.0')).toBe(false); expect(isPrerelease('0.3.0-rc.1')).toBe(true) })
it('only stable versions go live', () => { expect(shouldCommitManifest('0.1.0')).toBe(true); expect(shouldCommitManifest('0.1.0-rc.1')).toBe(false) })
it('rewrites only the [package] version', () => {
  const toml = '[package]\nname = "shareloom"\nversion = "0.2.0"\n\n[dependencies]\nserde = { version = "1" }\n'
  expect(setCargoVersion(toml, '0.3.0')).toBe(toml.replace('version = "0.2.0"', 'version = "0.3.0"'))
})
it('a CHANGELOG pre-release section does not count for the stable version', () => expect(changelogSection('## 0.3.0-rc.1\n- rc\n', '0.3.0')).toBeNull())
it('the CHANGELOG version is matched literally', () => expect(changelogSection('## 0x3y0\n- x\n', '0.3.0')).toBeNull())
it('a CHANGELOG heading may carry text after a space', () => expect(changelogSection('## 0.3.0 (2026-11-12)\n- A\n', '0.3.0')).toBe('- A'))
it('an empty CHANGELOG section is empty, not missing', () => expect(changelogSection('## 0.3.0\n\n## 0.2.0\n- C\n', '0.3.0')).toBe(''))
it('build metadata does not make a pre-release', () => { expect(isPrerelease('1.0.0+build-5')).toBe(false); expect(isPrerelease('1.0.0-rc.1+build')).toBe(true) })
it('skips rust-version before the [package] version', () => {
  const toml = '[package]\nname = "shareloom"\nrust-version = "1.99"\nversion = "0.2.0"\n'
  expect(setCargoVersion(toml, '0.3.0')).toBe('[package]\nname = "shareloom"\nrust-version = "1.99"\nversion = "0.3.0"\n')
})
