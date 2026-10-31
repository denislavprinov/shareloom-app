// scripts/release/sidecars.test.mjs
import { expect, it } from 'vitest'
import { expectedSidecars, smokeOutputOk } from './sidecars.mjs'

it('expectedSidecars', () => expect(expectedSidecars({ bundle: { externalBin: ['binaries/shareloom-llama-server', 'binaries/shareloom-rpc-server'] } }, 'x86_64-pc-windows-msvc')).toEqual(['src-tauri/binaries/shareloom-llama-server-x86_64-pc-windows-msvc.exe', 'src-tauri/binaries/shareloom-rpc-server-x86_64-pc-windows-msvc.exe']))
it('smokeOutputOk: the build number in the --version text', () => {
  expect(smokeOutputOk('version: 0.7.0-dev (build 11669, commit 620d2225c)\nbuilt with AppleClang 21.0.0.21000101 for Darwin arm64\n', 'b11669')).toBe(true)
  expect(smokeOutputOk('version: 0.7.0-dev (build 11668, commit 1234567)\n', 'b11669')).toBe(false)
  expect(smokeOutputOk('version: 116690\n', 'b11669')).toBe(false)
})
