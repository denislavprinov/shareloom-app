// Test doubles for the Rust core: sample payloads (the mockup's machine) and `mockCommands`,
// which answers every command in `Commands` and routes events through `emitMockEvent`.
import { emit } from '@tauri-apps/api/event'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import type { CommandName, EndpointInfo, Events, MachineIdentity, ProbeResult, SpeedResult } from './commands'

export { clearMocks }

export const sampleIdentity: MachineIdentity = {
  machineId: '6f1c2b9e-4d3a-4f8e-9b7c-2a5d1e0f3c48',
  nodeId: 'a3f1c9e27b5d4086c1e9f2a7b3d5c8e14f6a0b9d2c7e5f8a1b3d6c9e0f2a4b7d',
}

export const sampleProbe: ProbeResult = {
  machineId: sampleIdentity.machineId,
  name: 'Mira’s MacBook Pro',
  os: 'macos', osVersion: '15.4',
  cpuModel: 'Apple M3 Pro', cpuCores: 12,
  gpuModel: '18-core GPU', vramGB: 27, unifiedMemory: true,
  ramGB: 36,
  usableModelMemoryGB: 27,
  freeDiskGB: 412,
  networkId: '3f9a1c0d5e7b2a46',
  networkName: 'Home-5G',
}

export const sampleSpeed: SpeedResult = { downMbps: 480, upMbps: 42, latencyMs: 18 }

export const sampleEndpoint: EndpointInfo = {
  url: 'http://127.0.0.1:4141/v1',
  apiKey: 'sl-4Qm9Tz2Vx8Kc1Rw7Hn3fAb12Cd34Ef56Gh78Ij90Klm',
}

// `any`: each handler takes its own command's args.
type Handlers = Partial<Record<CommandName, (args: any) => unknown>>

const defaults: Required<Handlers> = {
  machine_identity: () => sampleIdentity,
  machine_probe: () => sampleProbe,
  speed_test: () => sampleSpeed,
  lan_announce: () => undefined,
  lan_scan: () => [],
  runtime_sync: () => undefined,
  runtime_status: () => ({ looms: [], nodeAddr: null }),
  endpoint_info: () => sampleEndpoint,
  google_sign_in: () => Promise.reject({ code: 'google/not-configured', message: 'Google sign-in isn’t configured in this build.' }),
  model_disk_usage: () => [],
  model_delete: () => undefined,
  'plugin:log|log': () => undefined,
}

// Installs the mock core. `handlers` override the defaults per command; an unknown command throws.
// Call `clearMocks` after each test.
export function mockCommands(handlers: Handlers = {}): { calls: { cmd: string; args: unknown }[] } {
  const calls: { cmd: string; args: unknown }[] = []
  const all: Handlers = { ...defaults, ...handlers }
  mockIPC((cmd, args) => {
    calls.push({ cmd, args })
    const handler = Object.hasOwn(all, cmd) ? all[cmd as CommandName] : undefined
    if (!handler) throw new Error(`mockCommands: unknown command ${cmd}`)
    return handler(args)
  }, { shouldMockEvents: true })
  return { calls }
}

export function emitMockEvent<K extends keyof Events>(name: K, payload: Events[K]): Promise<void> {
  return emit(name, payload)
}
