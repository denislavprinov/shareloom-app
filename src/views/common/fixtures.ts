// Test data for the views: three machines (the join check's), two models, four looms, members and
// requests. Node-safe (the flow test runs in `node`): no React, Testing Library or IPC mock imports.
// Every snapshot passes firestore.rules; names and numbers are illustrative.
import { Timestamp } from 'firebase/firestore'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { evaluateChecks } from '../../checks/evaluate'
import type { JoinRequest, Loom, MachineSnapshot, Member, Minimums } from '../../data/types'

const at = Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12))
const created = Timestamp.fromMillis(Date.UTC(2026, 9, 1, 12, 0))
const NETWORK_ID = '3f9a1c0d5e7b2a46'
const ALL_OS: Minimums['os'] = ['macos', 'windows', 'linux']

/** The mockup's machine: `sampleProbe` plus `sampleSpeed` (src/ipc/mocks.ts), copied, not imported. */
export const apple36: MachineSnapshot = {
  machineId: '6f1c2b9e-4d3a-4f8e-9b7c-2a5d1e0f3c48',
  name: 'Mira’s MacBook Pro',
  os: 'macos', osVersion: '15.4',
  cpuModel: 'Apple M3 Pro', cpuCores: 12,
  gpuModel: '18-core GPU', vramGB: 27, unifiedMemory: true,
  ramGB: 36,
  usableModelMemoryGB: 27,
  freeDiskGB: 412,
  networkId: NETWORK_ID,
  networkName: 'Home-5G',
  speed: { downMbps: 480, upMbps: 42, latencyMs: 18, at },
  appVersion: '0.1.0',
}

export const nvidia: MachineSnapshot = {
  machineId: 'm-nvidia', name: 'Tower', os: 'windows', osVersion: 'Windows 11',
  cpuModel: 'AMD Ryzen 9 7950X', cpuCores: 16, gpuModel: 'NVIDIA GeForce RTX 4090', vramGB: 24, unifiedMemory: false,
  ramGB: 64, usableModelMemoryGB: 24, freeDiskGB: 900, networkId: NETWORK_ID, networkName: null,
  speed: { downMbps: 300, upMbps: 50, latencyMs: 25, at },
  appVersion: '0.1.0',
}

export const cpu16: MachineSnapshot = {
  machineId: 'm-cpu', name: 'Box', os: 'linux', osVersion: 'Ubuntu 24.04',
  cpuModel: 'Intel Core i7-8700', cpuCores: 8, gpuModel: null, vramGB: null, unifiedMemory: false,
  ramGB: 16, usableModelMemoryGB: 9.6, freeDiskGB: 200, networkId: NETWORK_ID, networkName: null,
  speed: { downMbps: 200, upMbps: 30, latencyMs: 40, at },
  appVersion: '0.1.0',
}

/** The catalogue's two entries, copied, so the rules accept their IDs. */
export const models: CatalogueModel[] = [
  {
    id: 'placeholder-small', name: 'Placeholder small (Plan 3 replaces)', family: 'placeholder',
    ggufUrl: 'https://example.invalid/placeholder-small.gguf', sha256: '0'.repeat(64),
    sizeGB: 5.4, layers: 36, memoryGB: 9, license: 'placeholder',
  },
  {
    id: 'placeholder-large', name: 'Placeholder large (Plan 3 replaces)', family: 'placeholder',
    ggufUrl: 'https://example.invalid/placeholder-large.gguf', sha256: '0'.repeat(64),
    sizeGB: 24, layers: 64, memoryGB: 30, license: 'placeholder',
  },
]

const internetMinimums: Minimums = {
  cpuCores: 8, gpu: 'vram', vramGB: 16, ramGB: 32, os: ALL_OS, downMbps: 100, upMbps: 20, latencyMs: 100,
}
const lanMinimums: Minimums = {
  cpuCores: 4, gpu: 'none', vramGB: null, ramGB: 16, os: ALL_OS, downMbps: null, upMbps: null, latencyMs: null,
}

const loom = (l: Omit<Loom, 'status' | 'createdAt' | 'updatedAt'>): Loom => ({ ...l, status: 'open', createdAt: created, updatedAt: created })

export const internetPublic: Loom = loom({
  id: 'LM-T4GN-8RVA', name: 'Translators’ Guild', description: 'First drafts and terminology checks.',
  modelId: 'placeholder-small', network: 'internet', visibility: 'public', cap: 12, memberCount: 2,
  minimums: internetMinimums, ownerUid: 'u-sofia', ownerName: 'Sofia Marchetti',
})

export const lanPublic: Loom = loom({
  id: 'LM-F3BA-6PKW', name: 'Kreuzberg Flatshare', description: 'A home server for the flat.',
  modelId: 'placeholder-large', network: 'lan', visibility: 'public', cap: 6, memberCount: 3,
  minimums: lanMinimums, ownerUid: 'u-lena', ownerName: 'Lena Vogel',
})

export const privateLoom: Loom = loom({
  id: 'LM-R8WD-5KTP', name: 'Saturday Robotics Club', description: 'Build logs, parts lists, Arduino help.',
  modelId: 'placeholder-small', network: 'internet', visibility: 'private', cap: 8, memberCount: 4,
  minimums: { ...internetMinimums, cpuCores: 4, gpu: 'none', vramGB: null, ramGB: 16, downMbps: 50, upMbps: 10, latencyMs: 150 },
  ownerUid: 'u-tobias', ownerName: 'Tobias Klein',
})

export const fullLoom: Loom = loom({
  id: 'LM-Q3NE-6TXN', name: 'Indie Game Writers', description: 'Dialogue, quests and lore checks.',
  modelId: 'placeholder-small', network: 'internet', visibility: 'public', cap: 4, memberCount: 4,
  minimums: { ...internetMinimums, ramGB: 16 }, ownerUid: 'u-elena', ownerName: 'Elena Petrova',
})

const memberMachine = ({ name, os, cpuModel, gpuModel, ramGB, usableModelMemoryGB }: MachineSnapshot): Member['machine'] =>
  ({ name, os, cpuModel, gpuModel, ramGB, usableModelMemoryGB })

/** `internetPublic`'s members: the owner on `nvidia`, then this machine (`apple36`). */
export const members: Member[] = [
  {
    uid: 'u-sofia', role: 'owner', displayName: 'Sofia Marchetti', machineId: nvidia.machineId,
    nodeId: 'b7e3d1c90a2f4e68b5c1d9e3f7a2b4c6d8e0f1a3b5c7d9e1f3a5b7c9d1e3f5a7',
    machine: memberMachine(nvidia), city: 'Bologna', joinedAt: created,
  },
  {
    uid: 'u-mira', role: 'member', displayName: 'Mira Lindqvist', machineId: apple36.machineId,
    nodeId: 'a3f1c9e27b5d4086c1e9f2a7b3d5c8e14f6a0b9d2c7e5f8a1b3d6c9e0f2a4b7d',
    machine: memberMachine(apple36), city: 'Berlin', joinedAt: created,
  },
]

const clara: MachineSnapshot = {
  ...apple36, machineId: 'm-clara', name: 'Clara’s Mac Studio', osVersion: '15.3',
  cpuModel: 'Apple M2 Ultra', cpuCores: 24, gpuModel: '76-core GPU', vramGB: 96, ramGB: 128, usableModelMemoryGB: 96,
  networkId: 'c0d1e2f3a4b5c6d7', networkName: null,
  speed: { downMbps: 940, upMbps: 110, latencyMs: 12, at },
}

/** Pending requests to `internetPublic`; their checks are the join check's, all passing. */
export const requests: JoinRequest[] = [
  {
    uid: 'u-clara', loomId: internetPublic.id, ownerUid: internetPublic.ownerUid, status: 'pending',
    displayName: 'Clara Neumann', nodeId: 'c4a8e2f60b1d3c5e7a9b0d2f4e6a8c0b1d3e5f7a9c0e2b4d6f8a0c1e3b5d7f9a',
    machine: clara,
    checks: evaluateChecks({
      network: 'internet', minimums: internetMinimums, model: models[0], machine: clara, modelOnDiskGB: 0, sameNetwork: null,
    }).checks,
    allPass: true, createdAt: at, decidedAt: null,
  },
]
