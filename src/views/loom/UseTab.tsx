// A loom's Use tab: the chat over the local endpoint, and the local API that reaches the loom from apps on this
// machine. The chat history lives in this component only: never stored, never sent to Firestore.
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import type { CatalogueModel } from '../../catalogue/catalogue'
import { Icon } from '../../components/Icon'
import { subscribePresence } from '../../data/presence'
import type { Loom, Presence } from '../../data/types'
import { endpointInfo, type EndpointInfo } from '../../ipc/commands'
import { ChatError, streamChat, type ChatMessage, type ChatStatus } from '../../runtime/chat'
import { resubscribing } from '../common/background'
import { CopyButton } from '../common/CopyButton'
import { maskKey } from '../common/format'
import { Hint } from '../common/Hint'
import { useLooms } from '../common/LoomsContext'
import { ModelChip } from '../common/parts'
import { threadVar } from '../common/threads'
import { defaultThinking, readThinking, writeThinking } from './thinking'

const machines = (n: number) => `${n} ${n === 1 ? 'machine' : 'machines'}`

/** What a failed reply says; a stop isn't a failure and says nothing. */
function chatErrorText(e: unknown): string | null {
  const code = e instanceof ChatError ? e.code : null
  if (code === 'aborted') return null
  if (code === 'no_machine_serving') return 'No machine is serving this model right now.'
  if (code === 'invalid_api_key') return 'The API key was rejected.'
  return 'Something went wrong. Try again.'
}

/** Drops a reply that never got any text (a failure or a stop before the first word). */
const withoutEmptyReply = (log: ChatMessage[]) => {
  const last = log.at(-1)
  return last?.role === 'assistant' && last.content === '' ? log.slice(0, -1) : log
}

/** What the bubble says while a reply has no words yet. */
const waitText = (wait: ChatStatus): string => wait.kind === 'thinking'
  ? 'Thinking'
  : `Reading the chat, ${Math.min(100, Math.round((100 * wait.processed) / wait.total))}%`

/** The mockup's snippet; the loom ID is the model name on the local endpoint. */
const curlFor = (url: string, loomId: string) =>
  `curl ${url}/chat/completions \\\n  -H "Authorization: Bearer $SHARELOOM_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model": "${loomId}", "messages": [{"role": "user", "content": "Hello"}]}'`

export function UseTab({ loom, model }: { loom: Loom; model: CatalogueModel }) {
  const { mine } = useLooms()
  const [presence, setPresence] = useState<Record<string, Presence>>({})
  const [endpoint, setEndpoint] = useState<EndpointInfo | null>(null)
  const [endpointFailed, setEndpointFailed] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const [log, setLog] = useState<ChatMessage[]>([])
  const [draft, setDraft] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [wait, setWait] = useState<ChatStatus | null>(null)
  const [chatError, setChatError] = useState<string | null>(null)
  const [thinking, setThinking] = useState(() => readThinking(loom.id, defaultThinking(loom)))
  const reply = useRef<AbortController | null>(null)
  const logEl = useRef<HTMLOListElement>(null)

  useEffect(() => resubscribing((onError) => subscribePresence(loom.id, setPresence, { onError })), [loom.id])
  // Leaving the tab ends a reply still streaming.
  useEffect(() => () => reply.current?.abort(), [])
  useEffect(() => {
    const el = logEl.current
    if (el) el.scrollTop = el.scrollHeight
  }, [log])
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

  const toggle = (on: boolean) => {
    setThinking(on)
    writeThinking(loom.id, on)
  }

  async function send(text: string) {
    const history: ChatMessage[] = [...log, { role: 'user', content: text }]
    setLog([...history, { role: 'assistant', content: '' }])
    setDraft('')
    setChatError(null)
    setWait(null)
    const ac = new AbortController()
    reply.current = ac
    setStreaming(true)
    try {
      const info = endpoint ?? (await endpointInfo())
      await streamChat({
        url: info.url, apiKey: info.apiKey, loomId: loom.id, messages: history, signal: ac.signal, onStatus: setWait,
        extra: thinking ? undefined : model.thinkingOff,
        onDelta: (text) => setLog((cur) => {
          const last = cur.at(-1)
          return last?.role === 'assistant' ? [...cur.slice(0, -1), { ...last, content: last.content + text }] : cur
        }),
      })
    } catch (e) {
      setChatError(chatErrorText(e))
    } finally {
      setLog(withoutEmptyReply)
      reply.current = null
      setStreaming(false)
    }
  }

  // The button is Send, or Stop while a reply streams; Enter does what it says.
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (streaming) {
      reply.current?.abort()
      return
    }
    const text = draft.trim()
    if (text && canChat) void send(text)
  }

  return (
    <div className="use-grid">
      <section className="chat glass" aria-label={`Try ${model.name}`}>
        <div className="chat__head">
          <ModelChip model={model} />
          <span className="label-row">
            <span className="hint">{canChat ? `${machines(serving)} serving` : 'Chat starts when this loom serves.'}</span>
            <Hint about="the chat">The machine that answers can read your prompt.</Hint>
          </span>
          {model.thinkingOff && (
            <span className="label-row">
              <label className="switch">
                <input type="checkbox" role="switch" checked={thinking} onChange={(e) => toggle(e.target.checked)} />
                <span className="switch__track" aria-hidden="true" />
                Thinking
              </label>
              <Hint about="thinking">
                {model.id === 'gpt-oss-20b-mxfp4'
                  ? 'gpt-oss always thinks a little. Off thinks less.'
                  : 'Off answers sooner. On reasons first: better on maths and code.'}
              </Hint>
            </span>
          )}
        </div>
        {log.length === 0 ? (
          <div className="chat__log"><p className="empty">No messages yet.</p></div>
        ) : (
          <ol className="chat__log" ref={logEl}>
            {log.map((m, i) => (
              <li
                // The log only grows at its end.
                key={i} className={`msg msg--${m.role === 'user' ? 'you' : 'model'}`}
                style={{ '--c': threadVar(model.id) } as CSSProperties}
              >
                <span className="msg__who">{m.role === 'user' ? 'You' : <><i className="dot" />{model.name}</>}</span>
                {m.content === '' ? (
                  // Waiting for the first word: the dots, and what the wait is once the engine says.
                  <span className="bubble typing">
                    <span className="typing__dots" aria-hidden="true"><i /><i /><i /></span>
                    {wait && <span className="typing__label" role="status">{waitText(wait)}</span>}
                  </span>
                ) : (
                  <p className="bubble" style={{ whiteSpace: 'pre-wrap' }}>{m.content}</p>
                )}
              </li>
            ))}
          </ol>
        )}
        {chatError && <p className="hint is-warn" role="alert">{chatError}</p>}
        <form className="chat__form" onSubmit={submit}>
          <label className="sr" htmlFor="chat-input">Message {model.name}</label>
          <input
            className="input input--sm" id="chat-input" placeholder={`Message ${model.name}`} autoComplete="off"
            disabled={!canChat} value={draft} onChange={(e) => setDraft(e.target.value)}
          />
          {/* One button for both, so the focus stays on it when Send turns into Stop and back. */}
          <button className="btn btn--dark btn--sm" type="submit" disabled={!canChat && !streaming}>
            {streaming ? <><Icon name="x" size={16} />Stop</> : <><Icon name="send" size={16} />Send</>}
          </button>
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
