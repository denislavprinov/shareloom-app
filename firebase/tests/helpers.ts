// The emulator harness every rules and data-layer test uses. Users: alice (owner), bob (member),
// carol (requester), dave (stranger).
import { readFileSync } from 'node:fs'
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { deleteApp, initializeApp } from 'firebase/app'
import { connectDatabaseEmulator, getDatabase, ref, set, type Database } from 'firebase/database'
import {
  connectFirestoreEmulator, doc, getFirestore, setDoc, terminate, Timestamp, type DocumentData, type Firestore,
} from 'firebase/firestore'
import type { DataContext } from '../../src/data/context.ts'

export const PROJECT_ID = 'demo-shareloom'
export const LOOM = 'LM-AB12-CD34'

// The RTDB namespace is the first host label: `demo-shareloom` is where initializeTestEnvironment loads the
// rules and where seedRtdb and clearDatabase() act. `…-default-rtdb` would read an empty namespace.
const DATABASE_URL = 'https://demo-shareloom.firebaseio.com'

/** `host:port` from the variable `emulators:exec` sets, else the firebase.json port. */
function emulatorHost(value: string | undefined, fallback: string): { host: string; port: number } {
  const hostPort = value || fallback
  const colon = hostPort.lastIndexOf(':')
  return { host: hostPort.slice(0, colon), port: Number(hostPort.slice(colon + 1)) }
}

const firestoreHost = () => emulatorHost(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080')
const databaseHost = () => emulatorHost(process.env.FIREBASE_DATABASE_EMULATOR_HOST, '127.0.0.1:9000')

const rulesFile = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

export function setupEnv(): Promise<RulesTestEnvironment> {
  return initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: rulesFile('firestore.rules'), ...firestoreHost() },
    database: { rules: rulesFile('database.rules.json'), ...databaseHost() },
  })
}

let clients = 0

/** A fresh app signed in as `uid` (signed out when null). Close it in `afterEach`. */
export function clientFor(uid: string | null): DataContext & { close(): Promise<void> } {
  const app = initializeApp({ projectId: PROJECT_ID, databaseURL: DATABASE_URL }, `client-${uid ?? 'anon'}-${++clients}`)
  const db = getFirestore(app)
  const rtdb = getDatabase(app)
  const token = uid === null ? undefined : { mockUserToken: { sub: uid, user_id: uid } }
  const fs = firestoreHost()
  const rt = databaseHost()
  connectFirestoreEmulator(db, fs.host, fs.port, token)
  connectDatabaseEmulator(rtdb, rt.host, rt.port, token)
  return {
    db,
    rtdb,
    close: async () => {
      await terminate(db)
      await deleteApp(app)
    },
  }
}

/** Writes Firestore docs (path → data) with rules disabled. */
export function seed(env: RulesTestEnvironment, docs: Record<string, DocumentData>): Promise<void> {
  return env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore() as unknown as Firestore
    await Promise.all(Object.entries(docs).map(([path, data]) => setDoc(doc(db, path), data)))
  })
}

/** Writes an RTDB value with rules disabled. */
export function seedRtdb(env: RulesTestEnvironment, path: string, value: unknown): Promise<void> {
  return env.withSecurityRulesDisabled((c) => set(ref(c.database() as unknown as Database, path), value))
}

export const hoursAgo = (h: number): Timestamp => Timestamp.fromMillis(Date.now() - h * 3_600_000)

// Valid docs for seeds; overrides `o` are spread last.
type Over = Partial<Record<string, unknown>>
const nodeIdOf = (uid: string) => uid[0].repeat(64)                 // 'a…', 'b…', 'c…', 'd…': valid lowercase hex
const nameOf = (uid: string) => uid[0].toUpperCase() + uid.slice(1) // 'Alice', 'Bob', …
const minimums = (o: Over = {}) => ({ cpuCores: 4, gpu: 'any', vramGB: null, ramGB: 16, os: ['macos', 'windows', 'linux'],
  downMbps: 50, upMbps: 10, latencyMs: 150, ...o })
const snapshot = (o: Over = {}) => ({ machineId: 'm-test', name: 'Test machine', os: 'macos', osVersion: '15.4',
  cpuModel: 'Apple M3 Pro', cpuCores: 12, gpuModel: '18-core GPU', vramGB: 27, unifiedMemory: true, ramGB: 36,
  usableModelMemoryGB: 27, freeDiskGB: 412, networkId: '3f9a1c0d5e7b2a46', networkName: null, speed: null,
  appVersion: '0.1.0', ...o })
// The layout follows the network unless `o` sets it, so every lan loom stays valid (lan requires split).
const loom = (o: Over = {}) => ({ name: 'Test loom', description: '', modelId: 'qwen3-8b-q4km', network: 'internet',
  visibility: 'public', cap: 4, memberCount: 2, minimums: minimums(), ownerUid: 'alice', ownerName: 'Alice',
  status: 'open', createdAt: Timestamp.now(), updatedAt: Timestamp.now(), layout: o.network === 'lan' ? 'split' : 'copies',
  ...o })
const member = (uid: string, o: Over = {}) => ({ uid, role: uid === 'alice' ? 'owner' : 'member', displayName: nameOf(uid),
  machineId: `m-${uid}`, nodeId: nodeIdOf(uid), machine: { name: 'Test machine', os: 'macos', cpuModel: 'Apple M3 Pro',
  gpuModel: '18-core GPU', ramGB: 36, usableModelMemoryGB: 27 }, city: null, joinedAt: Timestamp.now(), ...o })
const request = (uid: string, o: Over = {}) => ({ uid, ownerUid: 'alice', status: 'pending', displayName: nameOf(uid),
  nodeId: nodeIdOf(uid), machine: snapshot({ machineId: `m-${uid}` }),
  checks: { cpu: { value: '12', minimum: '4', pass: true }, ram: { value: '36 GB', minimum: '16 GB', pass: true },
    'whole-model': { value: '27 GB', minimum: '7.3 GB', pass: true } },
  allPass: true, createdAt: Timestamp.now(), decidedAt: null, ...o })
export const fx = {                                                 // no self-references: avoids TS7022 (implicit any)
  minimums,
  snapshot,
  loom,
  /** A loom doc from before `layout` (production since 44b06a9): `loom(o)` without the field. */
  legacyLoom: (o: Over = {}) => {
    const { layout: _l, ...rest } = loom(o)
    return rest
  },
  member,
  /** A member with an amount. 7.3 GB is `qwen3-8b-q4km`'s memory, so the default holds on a copies loom and a split one. */
  givenMember: (uid: string, o: Over = {}) => member(uid, { givenMemoryGB: 7.3, computePct: 100, ...o }),
  request,
  /** A request with an offer; the default holds on a copies loom and a split one, as `givenMember`'s does. */
  offerRequest: (uid: string, o: Over = {}) => request(uid, { offer: { memoryGB: 7.3, computePct: 100 }, ...o }),
  usage: (uid: string, day: string, o: Over = {}) => ({ uid, day, requestsServed: 0, tokensServed: 0, requestsMade: 0,
    updatedAt: Timestamp.now(), ...o }),
}
