import { afterEach, expect, it, vi } from 'vitest'
import {
  endpointInfo, googleSignIn, isIpcError, lanAnnounce, lanScan, logToFile, machineIdentity, machineProbe, modelDelete, modelDiskUsage,
  onModelProgress, onRuntimeStatus, runtimeStatus, runtimeSync, speedTest, toIpcError,
} from './commands'
import { clearMocks, emitMockEvent, mockCommands, sampleEndpoint, sampleIdentity, sampleProbe, sampleSpeed } from './mocks'

afterEach(clearMocks)

it.each([
  [() => machineIdentity(), 'machine_identity', {}],
  [() => machineProbe(), 'machine_probe', {}],
  [() => speedTest(), 'speed_test', {}],
  [() => lanAnnounce([{ loomId: 'LM-AB12-CD34', public: true, name: 'n', modelId: 'm' }]), 'lan_announce', { looms: [expect.any(Object)] }],
  [() => lanScan(1500), 'lan_scan', { timeoutMs: 1500 }],
  [() => runtimeSync([]), 'runtime_sync', { looms: [] }],
  [() => runtimeStatus(), 'runtime_status', {}],
  [() => endpointInfo(), 'endpoint_info', {}],
  [() => modelDiskUsage(), 'model_disk_usage', {}],
  [() => modelDelete('qwen3-8b-q4km'), 'model_delete', { modelId: 'qwen3-8b-q4km' }],
  [() => logToFile('warn', 'm'), 'plugin:log|log', { level: 4, message: 'm' }],
  [() => logToFile('error', 'm'), 'plugin:log|log', { level: 5, message: 'm' }],
])('%#: calls %s with camelCase args', async (call, cmd, args) => {
  const { calls } = mockCommands()
  await call()
  expect(calls.at(-1)).toEqual({ cmd, args: expect.objectContaining(args) })
})
it('googleSignIn rejects with an IpcError', async () => {
  mockCommands()
  await expect(googleSignIn()).rejects.toSatisfy(isIpcError)
})
it('toIpcError normalises strings', () => expect(toIpcError('boom')).toEqual({ code: 'error', message: 'boom' }))
it('onRuntimeStatus receives emitted status', async () => {
  mockCommands(); const cb = vi.fn(); await onRuntimeStatus(cb)
  await emitMockEvent('runtime://status', { looms: [], nodeAddr: null }); expect(cb).toHaveBeenCalledWith({ looms: [], nodeAddr: null })
})
it('runtimeStatus mock default has the spec shape', async () => {
  mockCommands(); expect(await runtimeStatus()).toEqual({ looms: [], nodeAddr: null })
})

it.each([
  [{ code: 'google/timeout', message: 'm' }, { code: 'google/timeout', message: 'm' }],
  [new Error('bad'), { code: 'error', message: 'bad' }],
  [{ code: 7, message: 'm' }, { code: 'error', message: '[object Object]' }],
  [42, { code: 'error', message: '42' }],
  [undefined, { code: 'error', message: 'undefined' }],
])('toIpcError(%j)', (input, out) => expect(toIpcError(input)).toEqual(out))
it('wrappers reject with an IpcError when the core rejects with a string', async () => {
  mockCommands({ endpoint_info: () => Promise.reject('no endpoint') })
  await expect(endpointInfo()).rejects.toEqual({ code: 'error', message: 'no endpoint' })
})
it('an unknown command rejects', async () => {
  mockCommands()
  const { invoke } = await import('@tauri-apps/api/core')
  await expect(invoke('not_a_command', { x: 'm' })).rejects.toThrow('not_a_command')
})
it('mock defaults return the samples', async () => {
  mockCommands()
  expect(await machineIdentity()).toEqual(sampleIdentity)
  expect(await machineProbe()).toEqual(sampleProbe)
  expect(await speedTest()).toEqual(sampleSpeed)
  expect(await endpointInfo()).toEqual(sampleEndpoint)
  expect(await lanScan(10)).toEqual([])
  expect(await modelDiskUsage()).toEqual([])
})
it('handlers override defaults and receive the args', async () => {
  const beacon = { loomKey: 'k', loomId: null, name: null, modelId: null, machineId: 'mid', networkId: 'net' }
  const lan_scan = vi.fn(() => [beacon])
  mockCommands({ lan_scan })
  expect(await lanScan(500)).toEqual([beacon])
  expect(lan_scan).toHaveBeenCalledWith({ timeoutMs: 500 })
})
it('onModelProgress receives the emitted payload', async () => {
  mockCommands(); const cb = vi.fn(); await onModelProgress(cb)
  await emitMockEvent('model://progress', { modelId: 'm', bytes: 1, total: 2 })
  expect(cb).toHaveBeenCalledWith({ modelId: 'm', bytes: 1, total: 2 })
})
