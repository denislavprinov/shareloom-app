import { expect, it, vi } from 'vitest'
import { forwardConsole, LOG_MAX_CHARS } from './consoleLog'

const setup = (send = vi.fn(() => Promise.resolve())) => {
  const original = { warn: vi.fn(), error: vi.fn() }
  const target = { ...original }
  forwardConsole(send, target)
  return { send, original, target }
}

it('a warning still reaches the console and goes to the log file', () => {
  const { send, original, target } = setup()
  target.warn('Saving the config failed', 'offline')
  expect(original.warn).toHaveBeenCalledWith('Saving the config failed', 'offline')
  expect(send).toHaveBeenCalledWith('warn', 'Saving the config failed offline')
})

it('an error goes to the log file at error level', () => {
  const { send, original, target } = setup()
  target.error('boom')
  expect(original.error).toHaveBeenCalledWith('boom')
  expect(send).toHaveBeenCalledWith('error', 'boom')
})

it('an Error is written as its name, message and code', () => {
  const { send, target } = setup()
  target.warn('Repairing /acl failed', Object.assign(new Error('permission_denied at /acl/LM-1'), { code: 'PERMISSION_DENIED' }))
  expect(send).toHaveBeenCalledWith('warn', 'Repairing /acl failed Error: permission_denied at /acl/LM-1 (PERMISSION_DENIED)')
})

it('a code the message already names is not repeated', () => {
  const { send, target } = setup()
  const e = Object.assign(new Error('Firebase: Error (auth/network-request-failed).'), { name: 'FirebaseError', code: 'auth/network-request-failed' })
  target.warn(e)
  expect(send).toHaveBeenCalledWith('warn', 'FirebaseError: Firebase: Error (auth/network-request-failed).')
})

it('objects are written as JSON, and one that has none as String()', () => {
  const { send, target } = setup()
  const circular: Record<string, unknown> = {}
  circular.self = circular
  target.warn('Reconciling /acl left looms unrepaired', [{ loomId: 'LM-1', reason: 'timeout' }], circular, undefined)
  expect(send).toHaveBeenCalledWith('warn',
    'Reconciling /acl left looms unrepaired [{"loomId":"LM-1","reason":"timeout"}] [object Object] undefined')
})

it(`a record is cut to ${LOG_MAX_CHARS} characters`, () => {
  const { send, target } = setup()
  target.warn('x'.repeat(LOG_MAX_CHARS + 50))
  expect(send).toHaveBeenCalledWith('warn', `${'x'.repeat(LOG_MAX_CHARS - 1)}…`)
})

it('a refused write to the log file logs nothing more', async () => {
  const send = vi.fn(() => Promise.reject(new Error('no core')))
  const { original, target } = setup(send)
  target.warn('once')
  await Promise.resolve()
  await Promise.resolve()
  expect(original.warn).toHaveBeenCalledTimes(1)
  expect(original.error).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledTimes(1)
})
