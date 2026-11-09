// The Use tab's chat client: one streaming chat completion against this machine's local endpoint (OpenAI-compatible,
// server-sent events). Nothing here stores or logs a prompt or an answer.

export type ChatMessage = { role: 'user' | 'assistant'; content: string }

/** What a reply is waiting on before its first word: the engine reading the prompt, or the model thinking. */
export type ChatStatus = { kind: 'prompt'; processed: number; total: number } | { kind: 'thinking' }

/** A failed chat: the endpoint's OpenAI error `code` (`no_machine_serving`, `invalid_api_key`, …), or ours. */
export class ChatError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ChatError'
    this.code = code
  }
}

/**
 * Splits an SSE buffer into the `data:` payloads of its complete lines, and the unfinished tail to prepend to the
 * next chunk. Blank lines, comments (`:`) and other fields are dropped; `\r\n` endings are accepted.
 */
export function parseSseLines(buffer: string): { events: string[]; rest: string } {
  const lines = buffer.split('\n')
  const rest = lines.pop() ?? ''
  const events: string[] = []
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!line.startsWith('data:')) continue
    const data = line.slice(5)
    events.push(data.startsWith(' ') ? data.slice(1) : data)
  }
  return { events, rest }
}

type StreamEvent = {
  error?: { code?: unknown; message?: unknown }
  choices?: { delta?: { content?: unknown; reasoning_content?: unknown }; finish_reason?: unknown }[]
  prompt_progress?: { processed?: unknown; total?: unknown }
}

const aborted = () => new ChatError('aborted', 'The reply was stopped.')

/** The endpoint's OpenAI-shaped error, else the HTTP status as the code. */
async function errorOf(res: Response): Promise<ChatError> {
  try {
    const body = (await res.json()) as StreamEvent
    if (typeof body.error?.code === 'string') return new ChatError(body.error.code, String(body.error.message ?? ''))
  } catch {
    // Not JSON: fall through to the status.
  }
  return new ChatError(`http_${res.status}`, res.statusText)
}

/**
 * Streams one reply. `messages` is the conversation so far, ending with the new user message; the request's `model`
 * is the loom ID. Only `delta.content` reaches `onDelta`. `onStatus` hears the engine's prompt progress and, once, that
 * the model started thinking (Qwen3's `reasoning_content` comes first; its text is dropped).
 * `extra` adds request fields, such as a model's `thinkingOff`; the fixed fields win.
 * Throws `ChatError`: the endpoint's code, `aborted` once `signal` aborts, `network` when the endpoint can't be reached.
 */
export async function streamChat(o: {
  url: string
  apiKey: string
  loomId: string
  messages: ChatMessage[]
  extra?: Record<string, unknown>
  signal?: AbortSignal
  onDelta: (text: string) => void
  onStatus?: (status: ChatStatus) => void
}): Promise<{ finishReason: string | null }> {
  const { signal } = o
  if (signal?.aborted) throw aborted()
  let res: Response
  try {
    res = await fetch(`${o.url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${o.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...o.extra, model: o.loomId, messages: o.messages, stream: true, return_progress: true }),
      signal,
    })
  } catch (e) {
    if (signal?.aborted) throw aborted()
    throw new ChatError('network', e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) throw await errorOf(res)
  if (!res.body) return { finishReason: null }

  const reader = res.body.getReader()
  // Cancelling ends a pending read at once, whatever the body's source does with the signal.
  const cancel = () => {
    reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let finishReason: string | null = null
  let buffer = ''
  let thinking = false

  /** Handles one event; true at `[DONE]`. */
  const take = (data: string): boolean => {
    if (data === '[DONE]') return true
    let event: StreamEvent
    try {
      event = JSON.parse(data) as StreamEvent
    } catch {
      return false
    }
    if (event.error) {
      const code = typeof event.error.code === 'string' ? event.error.code : 'error'
      throw new ChatError(code, String(event.error.message ?? ''))
    }
    const { processed, total } = event.prompt_progress ?? {}
    if (typeof processed === 'number' && typeof total === 'number' && total > 0) {
      o.onStatus?.({ kind: 'prompt', processed, total })
    }
    const choice = event.choices?.[0]
    const reasoning = choice?.delta?.reasoning_content
    if (!thinking && typeof reasoning === 'string' && reasoning !== '') {
      thinking = true
      o.onStatus?.({ kind: 'thinking' })
    }
    const content = choice?.delta?.content
    if (typeof content === 'string' && content !== '') o.onDelta(content)
    if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason
    return false
  }

  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch (e) {
        if (signal?.aborted) throw aborted()
        throw new ChatError('network', e instanceof Error ? e.message : String(e))
      }
      if (signal?.aborted) throw aborted()
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true })
      const { events, rest } = parseSseLines(chunk.done ? `${buffer}\n` : buffer)
      buffer = rest
      for (const data of events) {
        if (take(data)) return { finishReason }
      }
      if (chunk.done) return { finishReason }
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    // Done early ([DONE] or an error event): let the connection go.
    reader.cancel().catch(() => {})
  }
}
