import { afterEach, expect, it, vi } from 'vitest'
import { ChatError, parseSseLines, streamChat, type ChatStatus } from './chat'

const URL = 'http://127.0.0.1:4141/v1'
const KEY = 'sl-4Qm9Tz2Vx8Kc1Rw7Hn3fAb12Cd34Ef56Gh78Ij90Klm'
const LOOM = 'LM-F3BA-6PKW'

const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`
const reasoning = (text: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: text } }] })}\n\n`
const finish = (reason: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`
const DONE = 'data: [DONE]\n\n'
/** llama-server's `return_progress` event, shaped as `server-task.cpp` writes it for a chat stream. */
const progress = (processed: number, total: number) => `data: ${JSON.stringify({
  choices: [{ finish_reason: null, index: 0, delta: { role: 'assistant', content: null } }],
  prompt_progress: { total, cache: 0, processed, time_ms: 5 },
})}\n\n`

/** An SSE body the test feeds by hand; `cancelled` turns true when the reader cancels it. */
function sse() {
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
  const state = { cancelled: false }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c
    },
    cancel() {
      state.cancelled = true
    },
  })
  const enc = new TextEncoder()
  return {
    body,
    state,
    push: (s: string) => ctrl?.enqueue(enc.encode(s)),
    close: () => ctrl?.close(),
  }
}

/** Stubs `fetch` with one answer and returns the mock. */
function answer(res: () => Response) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => res())
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('parses SSE chunks split mid-line', () => {
  const first = parseSseLines('data: {"a":1}\n\ndata: {"b":')
  expect(first).toEqual({ events: ['{"a":1}'], rest: 'data: {"b":' })
  const second = parseSseLines(`${first.rest}2}\r\n\r\n: keep-alive\nevent: x\ndata:[DONE]\n`)
  expect(second).toEqual({ events: ['{"b":2}', '[DONE]'], rest: '' })
  expect(parseSseLines('')).toEqual({ events: [], rest: '' })
  expect(parseSseLines('data: half')).toEqual({ events: [], rest: 'data: half' })
})

it('streams deltas in order', async () => {
  const s = sse()
  answer(() => new Response(s.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
  const got: string[] = []
  const done = streamChat({ url: URL, apiKey: KEY, loomId: LOOM, messages: [{ role: 'user', content: 'Count' }], onDelta: (t) => got.push(t) })

  // Qwen3 thinks first: the reasoning never reaches onDelta. A chunk boundary falls inside an event.
  s.push(reasoning('Let me count.'))
  const one = delta('1, ')
  s.push(one.slice(0, 20))
  s.push(one.slice(20) + delta('2, '))
  s.push(delta('') + delta('3'))
  s.push(finish('stop') + DONE)
  s.close()
  await expect(done).resolves.toEqual({ finishReason: 'stop' })
  expect(got).toEqual(['1, ', '2, ', '3'])
})

it('sends the loom ID as model', async () => {
  const s = sse()
  const fetch = answer(() => new Response(s.body, { status: 200 }))
  s.push(DONE)
  s.close()
  const messages = [
    { role: 'user' as const, content: 'Hello' },
    { role: 'assistant' as const, content: 'Hi.' },
    { role: 'user' as const, content: 'Count' },
  ]
  await streamChat({ url: URL, apiKey: KEY, loomId: LOOM, messages, onDelta: () => {} })

  expect(fetch).toHaveBeenCalledOnce()
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe(`${URL}/chat/completions`)
  expect(init?.method).toBe('POST')
  expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${KEY}`)
  expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json')
  expect(JSON.parse(String(init?.body))).toEqual({ model: LOOM, messages, stream: true, return_progress: true })
})

it('merges extra body fields under the fixed ones', async () => {
  const s = sse()
  const fetch = answer(() => new Response(s.body, { status: 200 }))
  s.push(DONE)
  s.close()
  const messages = [{ role: 'user' as const, content: 'Hello' }]
  await streamChat({
    url: URL, apiKey: KEY, loomId: LOOM, messages, onDelta: () => {},
    extra: { chat_template_kwargs: { enable_thinking: false }, stream: false, model: 'other' },
  })
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
    model: LOOM, messages, stream: true, return_progress: true, chat_template_kwargs: { enable_thinking: false },
  })
})

it('reports prompt progress, then thinking once, and never as text', async () => {
  const s = sse()
  answer(() => new Response(s.body, { status: 200 }))
  const got: string[] = []
  const status: ChatStatus[] = []
  const done = streamChat({
    url: URL, apiKey: KEY, loomId: LOOM, messages: [{ role: 'user', content: 'Hi' }], onDelta: (t) => got.push(t), onStatus: (x) => status.push(x),
  })
  s.push(progress(0, 62) + progress(58, 62))
  s.push(reasoning('Let') + reasoning(' me.'))
  s.push(delta('Hi') + DONE)
  s.close()
  await done

  expect(status).toEqual([
    { kind: 'prompt', processed: 0, total: 62 },
    { kind: 'prompt', processed: 58, total: 62 },
    { kind: 'thinking' },
  ])
  expect(got).toEqual(['Hi'])
})

it('ignores a progress event with nothing to measure', async () => {
  const s = sse()
  answer(() => new Response(s.body, { status: 200 }))
  const status: ChatStatus[] = []
  const done = streamChat({
    url: URL, apiKey: KEY, loomId: LOOM, messages: [{ role: 'user', content: 'Hi' }], onDelta: () => {}, onStatus: (x) => status.push(x),
  })
  s.push(progress(0, 0) + `data: ${JSON.stringify({ choices: [], prompt_progress: { total: '62', processed: 1 } })}\n\n` + DONE)
  s.close()
  await done

  expect(status).toEqual([])
})

it('throws the endpoint error code on an error event', async () => {
  const s = sse()
  answer(() => new Response(s.body, { status: 200 }))
  const got: string[] = []
  const done = streamChat({ url: URL, apiKey: KEY, loomId: LOOM, messages: [{ role: 'user', content: 'Hi' }], onDelta: (t) => got.push(t) })
  s.push(delta('Part'))
  s.push(`data: ${JSON.stringify({ error: { code: 'upstream_failed', message: 'The serving machine went away.', type: 'server_error' } })}\n\n`)
  s.close()

  const e = await done.catch((err: unknown) => err)
  expect(e).toBeInstanceOf(ChatError)
  expect(e).toMatchObject({ code: 'upstream_failed', message: 'The serving machine went away.' })
  expect(got).toEqual(['Part'])
})

it('abort stops the stream', async () => {
  const s = sse()
  const fetch = answer(() => new Response(s.body, { status: 200 }))
  const ac = new AbortController()
  const got: string[] = []
  const done = streamChat({
    url: URL, apiKey: KEY, loomId: LOOM, messages: [{ role: 'user', content: 'Hi' }], signal: ac.signal, onDelta: (t) => got.push(t),
  })
  s.push(delta('One'))
  await vi.waitFor(() => expect(got).toEqual(['One']))
  expect(fetch.mock.calls[0][1]?.signal).toBe(ac.signal)

  ac.abort()
  const e = await done.catch((err: unknown) => err)
  expect(e).toBeInstanceOf(ChatError)
  expect(e).toMatchObject({ code: 'aborted' })
  expect(s.state.cancelled).toBe(true)
  expect(got).toEqual(['One'])

  // Aborted before the answer: fetch never runs.
  fetch.mockClear()
  await expect(streamChat({
    url: URL, apiKey: KEY, loomId: LOOM, messages: [{ role: 'user', content: 'Hi' }], signal: ac.signal, onDelta: () => {},
  })).rejects.toMatchObject({ code: 'aborted' })
  expect(fetch).not.toHaveBeenCalled()
})

it('throws ChatError with the code on non-200 JSON', async () => {
  const body = { error: { message: 'No machine in this loom is serving.', type: 'unavailable', code: 'no_machine_serving' } }
  answer(() => new Response(JSON.stringify(body), { status: 503, headers: { 'Content-Type': 'application/json' } }))
  const onDelta = vi.fn()
  const e = await streamChat({ url: URL, apiKey: KEY, loomId: LOOM, messages: [{ role: 'user', content: 'Hi' }], onDelta }).catch((err: unknown) => err)
  expect(e).toBeInstanceOf(ChatError)
  expect(e).toMatchObject({ code: 'no_machine_serving', message: 'No machine in this loom is serving.' })
  expect(onDelta).not.toHaveBeenCalled()

  // Not JSON: the status stands in for the code.
  answer(() => new Response('Bad gateway', { status: 502 }))
  await expect(streamChat({ url: URL, apiKey: KEY, loomId: LOOM, messages: [], onDelta })).rejects.toMatchObject({ code: 'http_502' })

  // The endpoint unreachable: fetch itself rejects.
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new TypeError('Failed to fetch')
  }))
  await expect(streamChat({ url: URL, apiKey: KEY, loomId: LOOM, messages: [], onDelta })).rejects.toMatchObject({ code: 'network' })
})
