// A loom's Use tab: the chat (Plan 3 sends) and the local API that reaches the loom from apps on this machine.
import { useEffect, useState } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { Icon } from '../../components/Icon'
import { subscribePresence } from '../../data/presence'
import type { Loom, Presence } from '../../data/types'
import { endpointInfo, type EndpointInfo } from '../../ipc/commands'
import { resubscribing } from '../common/background'
import { CopyButton } from '../common/CopyButton'
import { maskKey } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms } from '../common/LoomsContext'
import { ModelChip } from '../common/parts'

const machines = (n: number) => `${n} ${n === 1 ? 'machine' : 'machines'}`

/** The mockup's snippet; the loom ID is the model name on the local endpoint. */
const curlFor = (url: string, loomId: string) =>
  `curl ${url}/chat/completions \\\n  -H "Authorization: Bearer $SHARELOOM_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model": "${loomId}", "messages": [{"role": "user", "content": "Hello"}]}'`

export function UseTab({ loom, model }: { loom: Loom; model: CatalogueModel }) {
  const { mine } = useLooms()
  const [presence, setPresence] = useState<Record<string, Presence>>({})
  const [endpoint, setEndpoint] = useState<EndpointInfo | null>(null)
  const [endpointFailed, setEndpointFailed] = useState(false)
  const [revealed, setRevealed] = useState(false)

  useEffect(() => resubscribing((onError) => subscribePresence(loom.id, setPresence, { onError })), [loom.id])
  useEffect(() => {
    let live = true
    endpointInfo().then((info) => {
      if (live) setEndpoint(info)
    }, (e: unknown) => {
      console.warn('Reading the local endpoint failed', e)
      if (live) setEndpointFailed(true)
    })
    return () => {
      live = false
    }
  }, [])

  // A paused member's requests go to peers, so this machine needn't serve for the chat to work.
  const serving = Object.values(presence).filter((p) => p.state === 'serving').length
  const iServe = mine.find((m) => m.loom.id === loom.id)?.runtime?.state === 'serving'
  const canChat = serving > 0 || iServe

  return (
    <div className="use-grid">
      <section className="chat glass" aria-label={`Try ${model.name}`}>
        <div className="chat__head">
          <ModelChip model={model} />
          <span className="label-row">
            <span className="hint">{canChat ? `${machines(serving)} serving` : 'Chat starts when this loom serves.'}</span>
            <Hint about="the chat">The machine that answers can read your prompt.</Hint>
          </span>
        </div>
        <div className="chat__log"><p className="empty">No messages yet.</p></div>
        <form className="chat__form" onSubmit={(e) => e.preventDefault()}>
          <label className="sr" htmlFor="chat-input">Message {model.name}</label>
          <input className="input input--sm" id="chat-input" placeholder={`Message ${model.name}`} autoComplete="off" disabled={!canChat} />
          <button className="btn btn--dark btn--sm" type="submit" disabled={!canChat}><Icon name="send" size={16} />Send</button>
        </form>
      </section>
      <section className="api" aria-labelledby="api-title">
        <div className="label-row">
          <h2 className="h2" id="api-title">Local API</h2>
          <Hint about="the local API">OpenAI-compatible. Listens on this machine; requests go to the loom.</Hint>
        </div>
        {endpointFailed && <p className="hint">Couldn’t read the local API.</p>}
        {endpoint && (
          <>
            <div className="field">
              <label htmlFor="api-endpoint">Endpoint</label>
              <div className="copy-field">
                <input className="input input--sm mono" id="api-endpoint" readOnly value={endpoint.url} />
                <CopyButton text={endpoint.url} what="endpoint" />
              </div>
            </div>
            <div className="field">
              <label htmlFor="api-model">Model</label>
              <div className="copy-field">
                <input className="input input--sm mono" id="api-model" readOnly value={loom.id} />
                <CopyButton text={loom.id} what="model name" />
              </div>
            </div>
            <div className="field">
              <div className="label-row">
                <label className="label" htmlFor="api-key">API key</label>
                <Hint about="the API key">Lets apps on this machine use your looms. Keep it private.</Hint>
              </div>
              <div className="copy-field">
                <input className="input input--sm mono" id="api-key" readOnly value={revealed ? endpoint.apiKey : maskKey(endpoint.apiKey)} />
                <button
                  type="button" className="btn btn--glass btn--sm btn--icon" aria-pressed={revealed} aria-controls="api-key"
                  aria-label="Show API key" onClick={() => setRevealed((r) => !r)}
                >
                  <Icon name={revealed ? 'eyeOff' : 'eye'} size={16} />
                </button>
                <CopyButton text={endpoint.apiKey} what="API key" />
              </div>
            </div>
            <div className="field">
              <div className="field__top">
                <span className="label" id="curl-label">curl</span>
                <CopyButton text={curlFor(endpoint.url, loom.id)} what="curl command" size="xs" />
              </div>
              <pre className="code" aria-labelledby="curl-label" tabIndex={0}><code>{curlFor(endpoint.url, loom.id)}</code></pre>
            </div>
          </>
        )}
      </section>
    </div>
  )
}
