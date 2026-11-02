// The typed wrappers for every Tauri command and event in the spec's UI ↔ Rust contract.
// The rest of the app reaches the Rust core only through this file, never `invoke` directly.
import { invoke, type InvokeArgs } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { MachineSnapshot, RuntimeLoom, RuntimeStatus } from '../data/types'

export type { UnlistenFn }

export interface MachineIdentity { machineId: string; nodeId: string }
export type ProbeResult = Omit<MachineSnapshot, 'speed' | 'appVersion'>
export interface SpeedResult { downMbps: number; upMbps: number; latencyMs: number }
export interface AnnouncedLoom { loomId: string; public: boolean; name: string; modelId: string }
// Public looms announce loomId; private looms announce only loomKey = hex(sha256(loomId))[0..16].
export interface LanBeacon {
  loomKey: string; loomId: string | null; name: string | null; modelId: string | null
  machineId: string; networkId: string
}
export interface EndpointInfo { url: string; apiKey: string }
export interface ModelProgress { modelId: string; bytes: number; total: number }
export interface GoogleIdToken { idToken: string }
export interface ModelFile { modelId: string; bytes: number; complete: boolean }

type NoArgs = Record<string, never>

export interface Commands {
  machine_identity: { args: NoArgs; result: MachineIdentity }
  machine_probe: { args: NoArgs; result: ProbeResult }
  speed_test: { args: NoArgs; result: SpeedResult }
  lan_announce: { args: { looms: AnnouncedLoom[] }; result: void }
  lan_scan: { args: { timeoutMs: number }; result: LanBeacon[] }
  runtime_sync: { args: { looms: RuntimeLoom[] }; result: void }   // full desired state, idempotent
  runtime_status: { args: NoArgs; result: RuntimeStatus }
  endpoint_info: { args: NoArgs; result: EndpointInfo }
  google_sign_in: { args: NoArgs; result: GoogleIdToken }
  model_disk_usage: { args: NoArgs; result: ModelFile[] }
  model_delete: { args: { modelId: string }; result: void }   // rejects `model/in-use` while a synced loom uses it
  'plugin:log|log': { args: { level: 4 | 5; message: string }; result: void }   // the log plugin's: one record in the app log
}
export type CommandName = keyof Commands

export interface Events {
  'runtime://status': RuntimeStatus
  'model://progress': ModelProgress
}

// Every command returns the core's `CommandError`, which serialises as `{ code, message }`.
export interface IpcError { code: string; message: string }

export function isIpcError(e: unknown): e is IpcError {
  return typeof e === 'object' && e !== null
    && typeof (e as IpcError).code === 'string' && typeof (e as IpcError).message === 'string'
}

export function toIpcError(e: unknown): IpcError {
  if (isIpcError(e)) return e
  if (typeof e === 'string') return { code: 'error', message: e }
  if (e instanceof Error) return { code: 'error', message: e.message }
  return { code: 'error', message: String(e) }
}

// Rejects with an `IpcError` whatever the core (or a mock) rejected with.
async function call<K extends CommandName>(cmd: K, args?: Commands[K]['args']): Promise<Commands[K]['result']> {
  try {
    return await invoke<Commands[K]['result']>(cmd, args as InvokeArgs | undefined)
  } catch (e) {
    throw toIpcError(e)
  }
}

export const machineIdentity = () => call('machine_identity')
export const machineProbe = () => call('machine_probe')
export const speedTest = () => call('speed_test')
export const lanAnnounce = (looms: AnnouncedLoom[]) => call('lan_announce', { looms })
export const lanScan = (timeoutMs: number) => call('lan_scan', { timeoutMs })
export const runtimeSync = (looms: RuntimeLoom[]) => call('runtime_sync', { looms })
export const runtimeStatus = () => call('runtime_status')
export const endpointInfo = () => call('endpoint_info')
export const googleSignIn = () => call('google_sign_in')
export const modelDiskUsage = () => call('model_disk_usage')
export const modelDelete = (modelId: string) => call('model_delete', { modelId })
// The plugin's `LogLevel` serialises as a number: 4 is Warn, 5 is Error. The record's target is `webview`.
export const logToFile = (level: 'warn' | 'error', message: string) =>
  call('plugin:log|log', { level: level === 'warn' ? 4 : 5, message })

function on<K extends keyof Events>(name: K, cb: (payload: Events[K]) => void): Promise<UnlistenFn> {
  return listen<Events[K]>(name, (e) => cb(e.payload))
}

export const onRuntimeStatus = (cb: (status: RuntimeStatus) => void) => on('runtime://status', cb)
export const onModelProgress = (cb: (progress: ModelProgress) => void) => on('model://progress', cb)
