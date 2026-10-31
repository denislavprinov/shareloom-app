// What this machine publishes in `/presence/{loomId}/{machineId}`, from the core's status for that loom. The
// presence writer adds `uid` and `lastSeen`, and throttles.
import type { PresenceInput } from '../data/presence'
import type { LoomDoc, ModelConfig, RuntimeStatus } from '../data/types'

/**
 * The RTDB rules accept only the five presence states, so `error` shows as `idle`; lan looms publish no address.
 * `standby` is set only while the core keeps this machine out of a split's chosen set (idle, "Standing by").
 */
export function presenceFromStatus(
  s: RuntimeStatus['looms'][number], loom: Pick<LoomDoc, 'network' | 'layout'>, config: ModelConfig, nodeAddr: string | null,
): PresenceInput {
  return {
    state: s.state === 'error' ? 'idle' : s.state,
    load: s.load,
    givenMemoryGB: config.memoryGB,
    layers: s.layers,
    nodeAddr: loom.network === 'internet' ? nodeAddr : null,
    ...(s.state === 'idle' && s.error === 'Standing by' ? { standby: true } : {}),
  }
}
