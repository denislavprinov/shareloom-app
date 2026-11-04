// The spec's "Data model (Firestore)" types and its UI ↔ Rust RuntimeLoom/RuntimeStatus, verbatim,
// plus the ID-carrying aliases and the RTDB shapes.
import type { Timestamp } from 'firebase/firestore'

export type OsFamily = 'macos' | 'windows' | 'linux';
export type NetworkMode = 'lan' | 'internet';
export type Layout = 'copies' | 'split';

export interface Minimums {
  cpuCores: number;                         // physical cores
  gpu: 'none' | 'any' | 'vram';
  vramGB: number | null;                    // set when gpu == 'vram'
  ramGB: number;
  os: OsFamily[];                           // non-empty
  downMbps: number | null;                  // null for lan
  upMbps: number | null;                    // null for lan
  latencyMs: number | null;                 // max round-trip to the relay; null for lan
}

export interface MachineSnapshot {          // what the probe found; also stored on requests
  machineId: string;
  name: string;                             // "Mira's MacBook Pro"
  os: OsFamily; osVersion: string;
  cpuModel: string; cpuCores: number;
  gpuModel: string | null; vramGB: number | null; unifiedMemory: boolean;
  ramGB: number;
  usableModelMemoryGB: number;              // the limit. apple: min(0.8 * ram, device total); accelerator: its total; none: 0.8 * ram; device list failed: apple 0.75 * ram, nvidia vram, else 0.6 * ram
  freeDiskGB: number;                       // in the app's model directory
  networkId: string | null;                 // hex(sha256(gateway MAC + subnet))[0..16]; null when offline
  networkName: string | null;               // only where the OS gives it without extra permissions
  speed: { downMbps: number; upMbps: number; latencyMs: number; at: Timestamp } | null;
  appVersion: string;
}

// users/{uid}                              read/write: that user
export interface UserDoc { displayName: string; createdAt: Timestamp; }

// users/{uid}/machines/{machineId}         read/write: that user
export type MachineDoc = MachineSnapshot & { nodeId: string; createdAt: Timestamp; updatedAt: Timestamp };

// users/{uid}/machines/{machineId}/configs/{loomId}   read/write: that user
export interface ModelConfig {
  memoryGB: number; gpuCapPct: number;      // 10..100
  runWhen: 'always' | 'plugged-in' | 'idle';
  paused: boolean; updatedAt: Timestamp;
}

// looms/{loomId}                           loomId matches /^LM-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/
export interface LoomDoc {
  name: string; description: string;
  modelId: string;                          // catalogue id; immutable
  network: NetworkMode;                     // immutable
  layout: Layout;                           // immutable; lan is always 'split'
  visibility: 'public' | 'private';
  cap: number;                              // 2..64, >= memberCount
  memberCount: number;                      // changed only in membership batches
  minimums?: Minimums;                      // legacy, never read by the new app
  givenTotalTenths?: number;                // int, tenths of a GB, sum of members' givenMemoryGB; missing reads as 0
  ownerUid: string; ownerName: string;
  status: 'open' | 'closed';
  createdAt: Timestamp; updatedAt: Timestamp;
}

// looms/{loomId}/members/{uid}
export interface MemberDoc {
  uid: string;                              // == doc id; lets collection-group queries find "my looms"
  role: 'owner' | 'member';
  displayName: string; machineId: string; nodeId: string;
  machine: Pick<MachineSnapshot, 'name' | 'os' | 'cpuModel' | 'gpuModel' | 'ramGB' | 'usableModelMemoryGB'>;
  city: string | null;
  joinedAt: Timestamp;
  givenMemoryGB?: number;                   // both or neither; written once
  computePct?: number;                      // int 10..100; the existing duty-cycle cap
}

// looms/{loomId}/requests/{uid}            one doc per person per loom
export interface JoinRequestDoc {
  uid: string;                              // == doc id; lets collection-group queries find "my requests"
  ownerUid: string;                         // copied from the loom; lets the owner query pending requests across looms
  status: 'pending' | 'approved' | 'declined' | 'withdrawn';
  displayName: string; nodeId: string;
  machine: MachineSnapshot;
  checks: Partial<Record<CheckId, { value: string; minimum: string; pass: boolean }>>;  // a map, so rules can test each key
  allPass: true;
  createdAt: Timestamp; decidedAt: Timestamp | null;
  offer?: { memoryGB: number; computePct: number };
}
export type CheckId = 'cpu' | 'gpu' | 'ram' | 'os' | 'down' | 'up' | 'latency' | 'same-network' | 'whole-model' | 'disk';

// looms/{loomId}/usage/{yyyy-mm-dd}_{uid}  written by that member's app, at most hourly
export interface UsageDoc { uid: string; day: string; requestsServed: number; tokensServed: number; requestsMade: number; updatedAt: Timestamp; }

export interface RuntimeLoom {
  loomId: string; network: NetworkMode; layout: Layout; modelId: string;
  config: ModelConfig;
  peers: { uid: string; machineId: string; nodeId: string; nodeAddr: string | null; givenMemoryGB: number | null; online: boolean;
           ready: boolean }[];              // from members + presence; ready: online, not downloading or paused
  head: { machineId: string } | null;       // lan and split internet: current /head/{loomId}
}
export interface RuntimeStatus {
  nodeAddr: string | null;                  // this machine's internet iroh address, published in presence
  looms: { loomId: string; state: 'serving' | 'loading' | 'downloading' | 'paused' | 'idle' | 'error';
           load: number; layers: [number, number] | null; isHead: boolean;
           error: string | null;            // also short reasons while idle/paused ("Waiting for a head", "On battery")
           usage: { day: string; requestsServed: number; tokensServed: number; requestsMade: number } }[];  // UTC day, persisted
}

// ID-carrying aliases: the document plus its ID
export type Loom = LoomDoc & { id: string }
export type Member = MemberDoc & { uid: string }
export type JoinRequest = JoinRequestDoc & { uid: string; loomId: string }

// Realtime Database: /presence/{loomId}/{machineId} and /head/{loomId}.
// RTDB drops null, so readers map a missing layers/nodeAddr to null.
export type PresenceState = 'serving' | 'loading' | 'downloading' | 'paused' | 'idle'
export type Presence = {
  uid: string; state: PresenceState; load: number; givenMemoryGB: number
  layers: [number, number] | null; nodeAddr: string | null; lastSeen: number
  standby?: boolean                         // set by the core's "Standing by"
}
export type Head = { machineId: string; uid: string; since: number }
