// The harness's states: `?s=<artboard>` picks one, by the digest's artboard name (`docs/design/woven-light/DIGEST.md`,
// all but Foundations, which isn't a screen), or `<Artboard>-<case>` for a state beyond the artboard's own. Each starts
// with what today's views can show; a view task adds its own states here. The stubs read `harnessData()`.
// Names and numbers are illustrative; every loom ID has to pass `LOOM_ID_RE`, or the routes miss the loom.
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { modelById } from '../../catalogue/catalogue'
import { evaluateFit } from '../../checks/fit'
import { loomKey } from '../../checks/loomId'
import type { Head, JoinRequest, Loom, MachineDoc, MachineSnapshot, Member, ModelConfig, Presence, RuntimeStatus, UsageDoc } from '../../data/types'
import type { Events, ProbeResult } from '../../ipc/commands'
import { sampleIdentity, type mockCommands } from '../../ipc/mocks'
import type { UpdaterState } from '../../update/updater'
import { allModels, apple36, cpu16, fullLoom, internetPublic, lanPublic, nvidia, requests, splitPublic } from '../../views/common/fixtures'
import { WAITS_FOR_ROOM } from '../../views/common/status'

const ME = 'u-mira'
const MY_NAME = 'Mira Lindqvist'
const TODAY = new Date().toISOString().slice(0, 10)
const AT = Timestamp.fromMillis(Date.UTC(2026, 9, 1, 12, 0))
const JUST_NOW = Timestamp.fromMillis(Date.now() - 12 * 60_000)
const TWO_HOURS_AGO = Timestamp.fromMillis(Date.now() - 2 * 3_600_000)
const HOME = apple36.networkId as string

/** A step after mount: `click` takes a selector, plus the element's exact text when the selector alone isn't enough. */
export type Step = { click: string; text?: string } | { fill: string; value: string }

export interface Data {
  mine: { loom: Loom; role: 'owner' | 'member' }[]
  publicLooms: Loom[]                                 // Discover's list
  looms: Loom[]                                       // found only by ID: lan beacons, join checks, requests
  myRequests: JoinRequest[]                           // pending, sent by this person
  ownerRequests: JoinRequest[]                        // pending, to looms this person owns
  myRequest: JoinRequest | null                       // this person's request to the loom the join check shows
  configs: Record<string, ModelConfig>
  members: Record<string, Member[]>
  presence: Record<string, Record<string, Presence>>
  heads: Record<string, Head>
  usage: Record<string, UsageDoc[]>
  storedMachine: MachineDoc | null
  updater: UpdaterState
  createdId: string
}

export interface Scenario {
  surface?: 'signin'                                  // default: the signed-in shell
  hash?: string
  data?: Partial<Data>
  commands?: NonNullable<Parameters<typeof mockCommands>[0]>
  steps?: Step[]
  chat?: string[]                                     // the chat's replies, in order: `main.tsx` answers every send
  progress?: Events['model://progress'][]             // sent once the view is listening: a download is only ever an event
}

export const harnessUser = {
  uid: ME, displayName: MY_NAME, email: 'mira@example.com', emailVerified: true, providerData: [{ providerId: 'google.com' }],
} as unknown as User

// A speed is on file, so nothing starts the background speed test.
export const EMPTY_DATA: Data = {
  mine: [], publicLooms: [], looms: [], myRequests: [], ownerRequests: [], myRequest: null, configs: {}, members: {}, presence: {},
  heads: {}, usage: {}, storedMachine: { ...apple36, nodeId: sampleIdentity.nodeId, createdAt: AT, updatedAt: AT },
  updater: { kind: 'idle' }, createdId: 'LM-4T7K-9WQE',
}

const loom = (l: Partial<Loom> & Pick<Loom, 'id' | 'name' | 'modelId'>): Loom => ({
  description: 'Illustrative.', network: 'internet', layout: 'copies', visibility: 'public', cap: 10, memberCount: 1,
  ownerUid: ME, ownerName: MY_NAME, status: 'open', createdAt: AT, updatedAt: AT, ...l,
})

const machine = (base: MachineSnapshot, machineId: string, name: string, over: Partial<MachineSnapshot> = {}): MachineSnapshot =>
  ({ ...base, machineId, name, ...over })
const jonas = machine(nvidia, 'm-jonas', 'Jonas’s Tower')
const lea = machine(apple36, 'm-lea', 'Lea’s MacBook Air', { cpuModel: 'Apple M2', gpuModel: '10-core GPU', vramGB: 18, ramGB: 24, usableModelMemoryGB: 18 })
const priya = machine(nvidia, 'm-priya', 'Priya’s PC', { gpuModel: 'NVIDIA GeForce RTX 3090', vramGB: 24 })
const tomas = machine(cpu16, 'm-tomas', 'Tomás’s Box')
const noor = machine(apple36, 'm-noor', 'Noor’s Mac Studio', { cpuModel: 'Apple M1 Ultra', gpuModel: '48-core GPU', vramGB: 48, ramGB: 64, usableModelMemoryGB: 48 })
const felix = machine(nvidia, 'm-felix', 'Felix’s PC', { gpuModel: 'NVIDIA GeForce RTX 4070 Ti', vramGB: 12 })
const sven = machine(nvidia, 'm-sven', 'Sven’s PC', { gpuModel: 'NVIDIA GeForce RTX 4080', vramGB: 16 })

function person(uid: string, displayName: string, m: MachineSnapshot, city: string | null = null, role: Member['role'] = 'member'): Member {
  const { machineId, name, os, cpuModel, gpuModel, ramGB, usableModelMemoryGB } = m
  return {
    uid, role, displayName, machineId, nodeId: `${uid}-node`, city, joinedAt: AT,
    machine: { name, os, cpuModel, gpuModel, ramGB, usableModelMemoryGB },
  }
}
const myself = (role: Member['role'] = 'member') => person(ME, MY_NAME, apple36, 'Berlin', role)
const gives = (m: Member, givenMemoryGB: number, computePct: number): Member => ({ ...m, givenMemoryGB, computePct })

const here = (uid: string, state: Presence['state'], givenMemoryGB: number, layers: Presence['layers'] = null, over: Partial<Presence> = {}): Presence =>
  ({ uid, state, load: state === 'serving' ? 0.2 : 0, givenMemoryGB, layers, nodeAddr: null, lastSeen: Date.now(), ...over })

const served = (uid: string, requestsServed: number): UsageDoc =>
  ({ uid, day: TODAY, requestsServed, tokensServed: requestsServed * 120, requestsMade: 0, updatedAt: AT })

const running = (loomId: string, state: RuntimeStatus['looms'][number]['state'], over: Partial<RuntimeStatus['looms'][number]> = {}): RuntimeStatus['looms'][number] => ({
  loomId, state, load: state === 'serving' ? 0.2 : 0, layers: null, isHead: false, error: null,
  usage: { day: TODAY, requestsServed: 0, tokensServed: 0, requestsMade: 0 }, ...over,
})
const statusOf = (...looms: RuntimeStatus['looms']): (() => RuntimeStatus) => () => ({ looms, nodeAddr: null })
const config = (memoryGB: number, paused = false): ModelConfig => ({ memoryGB, gpuCapPct: 80, runWhen: 'always', paused, updatedAt: AT })

const probeOf = ({ speed: _speed, appVersion: _appVersion, ...probe }: MachineSnapshot): ProbeResult => probe

/** A lan scan that sees `looms` on this machine's network. */
const scanSeeing = (...looms: Loom[]) => () => Promise.all(looms.map(async (l) => ({
  loomKey: await loomKey(l.id), loomId: l.id, name: l.name, modelId: l.modelId, machineId: 'm-lan-peer', networkId: HOME,
})))

// The owner's lan split, as on LoomSplit, LoomUse, LoomRequests and LoomSettings.
const berlin = loom({
  id: 'LM-7K3Q-92XD', name: 'Berlin Indie Hackers', modelId: 'qwen3-32b-q8', network: 'lan', layout: 'split', visibility: 'private',
  cap: 10, memberCount: 8, givenTotalTenths: 570,
})
const berlinData: Partial<Data> = {
  mine: [{ loom: berlin, role: 'owner' }],
  members: {
    [berlin.id]: [
      gives(myself('owner'), 9, 80), gives(person('u-jonas', 'Jonas Weber', jonas, 'Hamburg'), 8, 80), gives(person('u-lea', 'Lea Fischer', lea, 'Berlin'), 10, 70),
      gives(person('u-priya', 'Priya Nair', priya, 'Munich'), 6, 80), gives(person('u-tomas', 'Tomás Ortega', tomas, null), 4, 100),
      gives(person('u-noor', 'Noor Haddad', noor, 'Berlin'), 8, 60), gives(person('u-felix', 'Felix Brandt', felix, 'Berlin'), 6, 90), gives(person('u-sven', 'Sven Larsen', sven, 'Berlin'), 6, 80),
    ],
  },
  presence: {
    [berlin.id]: {
      [apple36.machineId]: here(ME, 'serving', 9, [0, 15]),
      [jonas.machineId]: here('u-jonas', 'serving', 8, [16, 29]),
      [lea.machineId]: here('u-lea', 'serving', 10, [30, 47]),
      [priya.machineId]: here('u-priya', 'serving', 6, [48, 57]),
      [tomas.machineId]: here('u-tomas', 'serving', 4, [58, 63]),
      [noor.machineId]: here('u-noor', 'idle', 8),
      [felix.machineId]: here('u-felix', 'downloading', 6),
    },
  },
  heads: { [berlin.id]: { machineId: apple36.machineId, uid: ME, since: 0 } },
  usage: { [berlin.id]: [served(ME, 312), served('u-jonas', 1204), served('u-lea', 620), served('u-priya', 282)] },
  configs: { [berlin.id]: config(9) },
}
const berlinServing = statusOf(running(berlin.id, 'serving', { layers: [0, 15], isHead: true, usage: { day: TODAY, requestsServed: 312, tokensServed: 37_440, requestsMade: 4 } }))

// A member of an internet copies loom, as on LoomCopies: ten bars of eleven members, 11,236 requests.
const lab = loom({
  id: 'LM-D4VX-3MZB', name: 'Long Context Lab', modelId: 'gpt-oss-20b-mxfp4', cap: 12, memberCount: 11, ownerUid: 'u-kenji', ownerName: 'Kenji Watanabe',
})
const chen = machine(apple36, 'm-chen', 'Chen’s Mac Studio', { cpuModel: 'Apple M2 Max', ramGB: 96 })
const ingrid = machine(nvidia, 'm-ingrid', 'Ingrid’s PC')
const arjun = machine(nvidia, 'm-arjun', 'Arjun’s PC', { gpuModel: 'NVIDIA GeForce RTX 4080', vramGB: 16 })
const labPeople: [Member, number][] = [
  [person('u-kenji', 'Kenji Watanabe', jonas, 'Osaka', 'owner'), 2_200], [person('u-omar', 'Omar Haddad', priya), 2_000], [person('u-daniel', 'Daniel Brooks', noor), 1_780],
  [person('u-hana', 'Hana Sato', lea), 1_550], [person('u-aoife', 'Aoife Byrne', sven), 1_220], [myself(), 846], [person('u-lucas', 'Lucas Martin', felix), 660],
  [person('u-chen', 'Chen Wei', chen), 440], [person('u-ingrid', 'Ingrid Solberg', ingrid), 330], [person('u-rafael', 'Rafael Costa', tomas), 210], [person('u-arjun', 'Arjun Mehta', arjun), 0],
]
const labState: Record<string, Presence['state'] | null> = { [ME]: 'paused', 'u-rafael': null, 'u-arjun': 'downloading' }
const labData: Partial<Data> = {
  mine: [{ loom: lab, role: 'member' }],
  members: { [lab.id]: labPeople.map(([m]) => m) },
  presence: {
    [lab.id]: Object.fromEntries(labPeople.flatMap(([m]) => {
      const state = labState[m.uid] === undefined ? 'serving' : labState[m.uid]
      return state ? [[m.machineId, here(m.uid, state, 13.6)]] : []
    })),
  },
  usage: { [lab.id]: labPeople.filter(([, n]) => n > 0).map(([m, n]) => served(m.uid, n)) },
  configs: { [lab.id]: config(13.6, true) },
}

// A member of an internet split, as on LoomInternetSplit.
const owls = loom({
  id: 'LM-H2NT-7YRC', name: splitPublic.name, modelId: 'qwen3.8-27b-q4km', layout: 'split', cap: 20, memberCount: 6, ownerUid: 'u-marcus', ownerName: 'Marcus Reid',
})
const owlsData: Partial<Data> = {
  mine: [{ loom: owls, role: 'member' }],
  members: {
    [owls.id]: [
      gives(person('u-marcus', 'Marcus Reid', jonas, 'Dublin', 'owner'), 8, 100), gives(myself(), 7, 80), gives(person('u-isabel', 'Isabel Costa', priya, 'Lisbon'), 6, 70),
      gives(person('u-tomas', 'Tomás Ortega', tomas, null), 6, 80), gives(person('u-noor', 'Noor Haddad', noor, 'Berlin'), 4, 60), gives(person('u-sven', 'Sven Larsen', sven, 'Berlin'), 5, 90),
    ],
  },
  presence: {
    [owls.id]: {
      [jonas.machineId]: here('u-marcus', 'serving', 8, [0, 23]),
      [apple36.machineId]: here(ME, 'serving', 7, [24, 43]),
      [priya.machineId]: here('u-isabel', 'serving', 6, [44, 63]),
      [tomas.machineId]: here('u-tomas', 'idle', 6, null, { standby: true }),
      [noor.machineId]: here('u-noor', 'idle', 4, null, { standby: true }),
    },
  },
  heads: { [owls.id]: { machineId: jonas.machineId, uid: 'u-marcus', since: 0 } },
  usage: { [owls.id]: [served('u-marcus', 920)] },
  configs: { [owls.id]: config(7) },
}

// The owner of a full split that's still short, as on LoomShort.
const harbour = loom({
  id: 'LM-J6GW-4KFA', name: 'Harbour Research', modelId: 'qwen3.8-27b-q4km', layout: 'split', cap: 3, memberCount: 3,
})
const priyaCpu = machine(cpu16, 'm-priya', 'Priya’s PC')
const harbourData: Partial<Data> = {
  mine: [{ loom: harbour, role: 'owner' }],
  members: {
    [harbour.id]: [
      gives(myself('owner'), 18, 80), gives(person('u-jonas', 'Jonas Weber', jonas, 'Hamburg'), 1.5, 40), gives(person('u-priya', 'Priya Nair', priyaCpu, 'Munich'), 1.5, 50),
    ],
  },
  presence: {
    [harbour.id]: {
      [apple36.machineId]: here(ME, 'idle', 18),
      [jonas.machineId]: here('u-jonas', 'idle', 1.5),
      [priyaCpu.machineId]: here('u-priya', 'idle', 1.5),
    },
  },
  configs: { [harbour.id]: config(18) },
}
// The same loom with one seat free: Priya is offline and the owner is about to remove her.
const harbourFreeSeat = { ...harbour, cap: 4 }
const harbourFreeSeatData: Partial<Data> = {
  ...harbourData,
  mine: [{ loom: harbourFreeSeat, role: 'owner' }],
  presence: { [harbour.id]: { [apple36.machineId]: here(ME, 'idle', 18), [jonas.machineId]: here('u-jonas', 'idle', 1.5) } },
}

// Join checks: looms this person isn't in.
const neukolln = loom({
  id: 'LM-C8RE-5TQM', name: 'Neukölln Writers’ Room', modelId: 'qwen3.8-27b-q4km', layout: 'split', cap: 3, memberCount: 1, ownerUid: 'u-hannah', ownerName: 'Hannah Keller',
})
const copyWontFit = loom({
  id: 'LM-P3SB-8VHD', name: 'Deep Archive', modelId: 'qwen3-32b-q8', cap: 6, memberCount: 2, ownerUid: 'u-aiko', ownerName: 'Aiko Tanaka',
})
const classrooms = loom({
  id: 'LM-Q7MT-6RGB', name: 'Qwen for Classrooms', modelId: 'qwen3-8b-q4km', cap: 8, memberCount: 3, ownerUid: 'u-david', ownerName: 'David Otieno',
})
const sunday = loom({
  id: 'LM-W5ZA-2EKN', name: 'Sunday Coders', modelId: 'gpt-oss-20b-mxfp4', layout: 'split', cap: 6, memberCount: 3, ownerUid: 'u-david', ownerName: 'David Otieno',
})
const joinCheck = (l: Loom) => `#join-check/${l.id}`

/** A request as `sendJoinRequest` stores it, with the join check's own rows. */
function requestTo(l: Loom, uid: string, displayName: string, m: MachineSnapshot): JoinRequest {
  const model = modelById(l.modelId)!
  return {
    uid, loomId: l.id, ownerUid: l.ownerUid, status: 'pending', displayName, nodeId: `${uid}-node`, machine: m,
    checks: evaluateFit({
      network: l.network, layout: l.layout, model, machine: m, modelOnDiskGB: 0, sameNetwork: l.network === 'lan' ? true : null, giveGB: model.memoryGB,
    }).checks,
    allPass: true, createdAt: JUST_NOW, decidedAt: null,
  }
}

// Discover: a card of every kind. What's free is the machine's, so one page can't show both `free` and `little-free`:
// `little-free` is on Discover-no-lan, where this machine has given nearly all it has.
const givingHere = (gb: number): Member => ({ ...myself(), givenMemoryGB: gb, computePct: 80 })
const lanKreuzberg = { ...lanPublic, givenTotalTenths: 140 }   // no-disk: its 34.8 GB file is over DISCOVER_DISK_GB
const lanNeighbour = loom({
  id: 'LM-B9CN-3HXW', name: 'Kiez Workshop', modelId: 'qwen3-8b-q4km', network: 'lan', layout: 'split', cap: 6, memberCount: 2,
  ownerUid: 'u-lea', ownerName: 'Lea Fischer', givenTotalTenths: 35,
})
const member = { ...internetPublic, memberCount: 3 }
const fitting = loom({
  id: 'LM-N4RB-7SCH', name: 'Open Science Nairobi', description: 'Paper summaries and grant drafts.', modelId: 'ministral-3-14b-q4km', cap: 10, memberCount: 5,
  ownerUid: 'u-david', ownerName: 'David Otieno',
})
const fullShort = loom({
  id: 'LM-H8RB-2CPA', name: 'Harbour Street Co-op', description: 'Grant writing for the neighbourhood.', modelId: 'gpt-oss-20b-mxfp4', layout: 'split', cap: 3, memberCount: 3,
  ownerUid: 'u-anna', ownerName: 'Anna Lindberg', givenTotalTenths: 115,
})
const trains = loom({
  id: 'LM-M8TR-3KWD', name: 'Model Train Club', description: 'Timetables and wiring.', modelId: 'qwen3-32b-q8', layout: 'split', cap: 6, memberCount: 3,
  ownerUid: 'u-lea', ownerName: 'Lea Fischer', givenTotalTenths: 240,
})
const discoverLooms = [
  member, { ...splitPublic, givenTotalTenths: 180 }, fitting, classrooms, copyWontFit, { ...neukolln, givenTotalTenths: 140 }, fullShort, fullLoom,
]
const DISCOVER_DISK_GB = 30
const discoverData: Partial<Data> = {
  mine: [{ loom: member, role: 'member' }],
  members: { [member.id]: [givingHere(7.3)] },
  publicLooms: discoverLooms,
  looms: [lanKreuzberg, lanNeighbour],
  myRequests: [requestTo(classrooms, ME, MY_NAME, apple36)],
}
const discoverNoLanData: Partial<Data> = {
  ...discoverData,
  mine: [{ loom: member, role: 'member' }, { loom: trains, role: 'member' }],
  members: { [member.id]: [givingHere(7.3)], [trains.id]: [givingHere(19.5)] },
  publicLooms: [trains, ...discoverLooms],
}

// The two people waiting on the Berlin loom, as on MyLooms and LoomRequests.
const berlinRequests: JoinRequest[] = [
  { ...requestTo(berlin, 'u-clara', 'Clara Neumann', requests[0].machine), offer: { memoryGB: 16, computePct: 80 } },
  { ...requestTo(berlin, 'u-emil', 'Emil Roth', sven), createdAt: TWO_HOURS_AGO, offer: { memoryGB: 8, computePct: 60 } },
]

// The artboard's four looms and one request. A copies loom holds the whole model, so this reads 23.3 of 27 where the artboard says 24.
const myLoomsData: Partial<Data> = {
  mine: [{ loom: berlin, role: 'owner' }, { loom: lab, role: 'member' }, { loom: owls, role: 'member' }, { loom: classrooms, role: 'member' }],
  looms: [fitting],
  members: { ...berlinData.members, ...labData.members, ...owlsData.members, [classrooms.id]: [gives(myself(), 7.3, 80)] },
  presence: { ...berlinData.presence, ...labData.presence, ...owlsData.presence },
  heads: { ...berlinData.heads, ...owlsData.heads },
  usage: { ...berlinData.usage, ...labData.usage, ...owlsData.usage },
  configs: { ...berlinData.configs, ...labData.configs, ...owlsData.configs, [classrooms.id]: config(7.3) },
  myRequests: [requestTo(fitting, ME, MY_NAME, apple36)],
  ownerRequests: berlinRequests,
  updater: { kind: 'ready', version: '0.3.1' },
}
const myLoomsStatus = statusOf(
  running(berlin.id, 'serving', { layers: [0, 15], isHead: true, usage: { day: TODAY, requestsServed: 312, tokensServed: 37_440, requestsMade: 4 } }),
  running(lab.id, 'paused', { usage: { day: TODAY, requestsServed: 846, tokensServed: 101_520, requestsMade: 0 } }),
  running(owls.id, 'serving', { layers: [24, 43] }),
  running(classrooms.id, 'downloading'),
)

const noGpuPc = machine(cpu16, sampleIdentity.machineId, 'Noor’s PC', { ramGB: 32, usableModelMemoryGB: 25.6 })
const pc16 = machine(cpu16, sampleIdentity.machineId, 'Noor’s PC', { ramGB: 16, usableModelMemoryGB: 12.8 })
const mac16 = machine(apple36, sampleIdentity.machineId, 'Mira’s MacBook Air', { cpuModel: 'Apple M3', gpuModel: '10-core GPU', vramGB: 11.8, ramGB: 16, usableModelMemoryGB: 11.8 })
const storedAs = (m: MachineSnapshot): MachineDoc => ({ ...m, nodeId: sampleIdentity.nodeId, createdAt: AT, updatedAt: AT })
/** The same member docs, with my own naming this machine: a member doc carries the machine it joined from. */
const myDocsOn = (m: MachineSnapshot, all: Data['members']): Data['members'] => Object.fromEntries(Object.entries(all).map(([id, list]) => [
  id, list.map((x) => (x.uid === ME ? { ...x, machine: person(ME, MY_NAME, m).machine } : x)),
]))
// MachineMemory's two 16 GB cases: the copy that's past 60% of a PC's RAM, and the loom a Mac has no room left for.
const translators = loom({
  id: 'LM-T9GV-4WKC', name: 'Translators’ Guild', modelId: 'ministral-3-14b-q4km', cap: 8, memberCount: 3, ownerUid: 'u-david', ownerName: 'David Otieno',
})
const onSixteen = (m: MachineSnapshot, withClassrooms: boolean): Partial<Data> => ({
  mine: [{ loom: translators, role: 'member' }, ...(withClassrooms ? [{ loom: classrooms, role: 'member' as const }] : [])],
  members: myDocsOn(m, { [translators.id]: [gives(myself(), 10.6, 80)], [classrooms.id]: [gives(myself(), 7.3, 70)] }),
  configs: { [translators.id]: config(10.6), [classrooms.id]: config(7.3) },
  storedMachine: storedAs(m),
})
const smallPc = machine(cpu16, sampleIdentity.machineId, 'Noor’s PC', { ramGB: 12, usableModelMemoryGB: 9.6 })
const gpuPc = machine(nvidia, sampleIdentity.machineId, 'Noor’s PC', { gpuModel: 'RTX 4060', vramGB: 8, ramGB: 32, usableModelMemoryGB: 8 })
const onDisk = (modelId: string, gb: number, complete = true) => ({ modelId, bytes: gb * 1e9, complete })

// The join checks that show a chosen amount: the memory slider's stops run 1, 1.5, 2, … so 2.5 GB is stop 3.
const MEMORY_SLIDER = 'input[type="range"]'
const giving = (gb: number): Step => ({ fill: MEMORY_SLIDER, value: String((gb - 1) * 2) })
const elsewhere: Partial<Data> = { mine: [{ loom: trains, role: 'member' }], members: { [trains.id]: [givingHere(23.3)] } }
const writers = { ...neukolln, givenTotalTenths: 180 }
const hardware = loom({
  id: 'LM-K3FV-8DWT', name: 'Kiez Hardware Lab', modelId: 'mistral-small-3.2-24b-q8', network: 'lan', layout: 'split', cap: 8, memberCount: 3,
  ownerUid: 'u-lea', ownerName: 'Lea Fischer', givenTotalTenths: 120,
})
const sundayEnough = { ...sunday, givenTotalTenths: 160 }

// One message in the Use tab's chat. Clicking waits for Send: while a reply streams, the same button is Stop.
const say = (text: string): Step[] => [{ fill: '#chat-input', value: text }, { click: '.composer button', text: 'Send' }]

const COPIES: Step = { click: '.seg button', text: 'Copies' }
const pickModel = (id: string): Step => ({ click: `[id="create-model-${id}"]` })
// As on Create and Created: 18 of 22.2 GB, three seats. The cap's ruler comes first on the form; the amount's is the first in its card.
const eighteenOfThree: Step[] = [
  pickModel('qwen3.8-27b-q4km'), { fill: MEMORY_SLIDER, value: '3' }, { fill: `.cfg__grid ${MEMORY_SLIDER}`, value: '34' },
]

export const scenarios: Record<string, Scenario> = {
  Main: { surface: 'signin' },
  SignInCreate: { surface: 'signin', steps: [{ click: '.seg button', text: 'Create account' }] },

  Discover: {
    hash: '#discover', data: discoverData,
    commands: { lan_scan: scanSeeing(lanKreuzberg, lanNeighbour), machine_probe: () => probeOf({ ...apple36, freeDiskGB: DISCOVER_DISK_GB }) },
  },
  'Discover-no-lan': { hash: '#discover', data: discoverNoLanData },

  JoinCheck: { hash: joinCheck(writers), data: { ...elsewhere, looms: [writers] }, steps: [giving(2.5)] },
  // The disk row's input never settles, so the check stays mid-run with rows done and one testing.
  JoinRunning: {
    hash: joinCheck(lanPublic), data: { looms: [lanPublic] },
    commands: { lan_scan: scanSeeing(lanPublic), model_disk_usage: () => new Promise(() => {}) },
  },
  JoinFailed: { hash: joinCheck(copyWontFit), data: { looms: [copyWontFit] } },
  JoinCases: {
    hash: joinCheck(hardware), data: { looms: [hardware] },
    commands: { lan_scan: scanSeeing(hardware), machine_probe: () => probeOf(gpuPc) },
  },
  'JoinCases-copies': { hash: joinCheck(fitting), data: { ...elsewhere, looms: [fitting] } },
  'JoinCases-no-gpu': { hash: joinCheck(sunday), data: { looms: [sunday] }, commands: { machine_probe: () => probeOf(smallPc) }, steps: [giving(5)] },
  'JoinCases-enough': { hash: joinCheck(sundayEnough), data: { looms: [sundayEnough] }, steps: [giving(4)] },
  'JoinCases-sent': {
    hash: joinCheck(classrooms),
    data: { looms: [classrooms], myRequest: { ...requestTo(classrooms, ME, MY_NAME, apple36), offer: { memoryGB: 7.3, computePct: 70 } } },
  },

  MyLooms: {
    hash: '#my-looms', data: myLoomsData, commands: { runtime_status: myLoomsStatus },
    progress: [{ modelId: classrooms.modelId, bytes: 3.1e9, total: 5e9 }],
  },

  LoomSplit: { hash: `#loom/${berlin.id}`, data: berlinData, commands: { runtime_status: berlinServing } },
  LoomCopies: { hash: `#loom/${lab.id}`, data: labData, commands: { runtime_status: statusOf(running(lab.id, 'paused')) } },
  LoomInternetSplit: { hash: `#loom/${owls.id}`, data: owlsData, commands: { runtime_status: statusOf(running(owls.id, 'serving', { layers: [24, 43] })) } },
  LoomShort: { hash: `#loom/${harbour.id}`, data: harbourData, commands: { runtime_status: statusOf(running(harbour.id, 'idle')) } },
  'LoomShort-free-seat': {
    hash: `#loom/${harbour.id}`, data: harbourFreeSeatData, commands: { runtime_status: statusOf(running(harbour.id, 'idle')) },
    steps: [{ click: '.act button', text: 'Remove Priya Nair' }],
  },
  LoomUse: {
    hash: `#loom/${berlin.id}/use`, data: berlinData, commands: { runtime_status: berlinServing },
    steps: [...say('Regex for a German postcode?'), ...say('Commit message: added retry with backoff to the webhook sender.'), ...say('Shorter?')],
    chat: ['^\\d{5}$. Keep it as text, or 01067 (Dresden) loses its leading zero.', 'Retry webhook delivery with exponential backoff', 'Add backoff to webhook retries'],
  },
  LoomRequests: {
    hash: `#loom/${berlin.id}/requests`,
    data: { ...berlinData, ownerRequests: berlinRequests },
    commands: { runtime_status: berlinServing },
  },
  // Both confirms open, as on the artboard.
  LoomSettings: {
    hash: `#loom/${berlin.id}/settings`, data: berlinData, commands: { runtime_status: berlinServing },
    steps: [{ click: '[aria-controls="transfer-confirm"]' }, { click: '[aria-controls="close-confirm"]' }],
  },

  Create: { hash: '#create', data: elsewhere, steps: eighteenOfThree },
  'Create-copies': { hash: '#create', data: elsewhere, steps: [COPIES, pickModel('qwen3.8-27b-q4km')] },
  'Create-too-big': { hash: '#create', steps: [COPIES, pickModel(allModels.at(-1)!.id)] },
  Created: {
    hash: '#create',
    steps: [...eighteenOfThree, { fill: '#create-name', value: 'Neukölln Writers’ Room' }, { click: 'button[type="submit"]' }],
  },

  Machine: {
    hash: '#machine', data: myLoomsData,
    commands: { runtime_status: myLoomsStatus, model_disk_usage: () => [onDisk('qwen3-32b-q8', 34.8), onDisk('gpt-oss-20b-mxfp4', 12.1), onDisk('qwen3.8-27b-q4km', 19), onDisk('qwen3-8b-q4km', 3.1, false)] },
    progress: [{ modelId: classrooms.modelId, bytes: 3.1e9, total: 5e9 }],
  },
  // Delete's confirm, open on the deck: only a model no loom uses has one, and `hidden` rows never reach the audit.
  'Machine-delete-confirm': {
    hash: '#machine', data: myLoomsData,
    commands: { runtime_status: myLoomsStatus, model_disk_usage: () => [onDisk('qwen3-32b-q8', 34.8), onDisk(fitting.modelId, 8.2)] },
    steps: [{ click: `[aria-controls="model-confirm-${fitting.modelId}"]` }],
  },
  // As on MachineMemory's "When memory runs out": nothing here is paused, so it's over the limit and one loom waits.
  MachineMemory: {
    hash: '#machine',
    data: {
      ...myLoomsData, configs: { ...myLoomsData.configs, [lab.id]: config(13.6) },
      members: myDocsOn(noGpuPc, myLoomsData.members!),
      storedMachine: storedAs(noGpuPc),
    },
    commands: {
      machine_probe: () => probeOf(noGpuPc),
      model_disk_usage: () => [onDisk('qwen3-32b-q8', 34.8), onDisk('gpt-oss-20b-mxfp4', 12.1), onDisk('qwen3.8-27b-q4km', 19), onDisk('qwen3-8b-q4km', 5)],
      runtime_status: statusOf(
        running(berlin.id, 'serving', { layers: [0, 15], isHead: true }), running(lab.id, 'paused', { error: WAITS_FOR_ROOM }),
        running(owls.id, 'serving', { layers: [24, 43] }), running(classrooms.id, 'serving'),
      ),
    },
  },
  'MachineMemory-16gb-pc': {
    hash: '#machine', data: onSixteen(pc16, false),
    commands: { machine_probe: () => probeOf(pc16), model_disk_usage: () => [onDisk(translators.modelId, 8.2)], runtime_status: statusOf(running(translators.id, 'serving')) },
  },
  'MachineMemory-16gb-mac': {
    hash: '#machine', data: onSixteen(mac16, true),
    commands: {
      machine_probe: () => probeOf(mac16),
      model_disk_usage: () => [onDisk(translators.modelId, 8.2), onDisk(classrooms.modelId, 5)],
      runtime_status: statusOf(running(translators.id, 'serving'), running(classrooms.id, 'paused', { error: WAITS_FOR_ROOM })),
    },
  },
}

export function scenarioFrom(search: string): Scenario | null {
  const name = new URLSearchParams(search).get('s') ?? ''
  return Object.hasOwn(scenarios, name) ? scenarios[name] : null
}

let data: Data | undefined

/** This page's scenario data over the empty set. The same object each call: `getUpdaterState` backs `useSyncExternalStore`. */
export function harnessData(): Data {
  data ??= { ...EMPTY_DATA, ...scenarioFrom(location.search)?.data }
  return data
}

export function loomById(id: string): Loom | null {
  const { mine, publicLooms, looms } = harnessData()
  return [...mine.map((m) => m.loom), ...publicLooms, ...looms].find((l) => l.id === id) ?? null
}
