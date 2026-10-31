// What this machine publishes in `/presence/{loomId}/{machineId}`, from the core's status for that loom. The
// presence writer adds `uid` and `lastSeen`, and throttles.
import type { PresenceInput } from '../data/presence'
import type { ModelConfig, NetworkMode, RuntimeStatus } from '../data/types'

/** The RTDB rules accept only the five presence states, so `error` shows as `idle`; lan looms publish no address. */
export function presenceFromStatus(
  s: RuntimeStatus['looms'][number], network: NetworkMode, config: ModelConfig, nodeAddr: string | null,
): PresenceInput {
  return {
    state: s.state === 'error' ? 'idle' : s.state,
    load: s.load,
    givenMemoryGB: config.memoryGB,
    layers: s.layers,
    nodeAddr: network === 'internet' ? nodeAddr : null,
  }
}
