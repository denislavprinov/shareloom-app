import { beforeEach, describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { go, parseHash, useRoute } from './router'

describe('parseHash', () => {
  it.each([
    ['', 'discover', []], ['#my-looms', 'my-looms', []], ['#loom/LM-7K3Q-92XD/requests', 'loom', ['LM-7K3Q-92XD', 'requests']],
    ['#join-check/LM-7K3Q-92XD', 'join-check', ['LM-7K3Q-92XD']], ['#nope/x', 'discover', []], ['#create', 'create', []],
  ])('parseHash(%j)', (hash, name, args) => expect(parseHash(hash)).toMatchObject({ name, args }))

  it('parses the query', () => expect(parseHash('#discover?qualify=1').query.get('qualify')).toBe('1'))

  it('URI-decodes the args', () => expect(parseHash('#loom/Kreuzberg%20Flatshare').args).toEqual(['Kreuzberg Flatshare']))
})

describe('useRoute', () => {
  // replaceState sets the hash without queueing a hashchange that could land mid-test.
  beforeEach(() => history.replaceState(null, '', '#create'))

  it('go to the current hash re-renders', () => {
    const { result } = renderHook(() => useRoute())
    const before = result.current
    act(() => go('#create'))
    expect(result.current).not.toBe(before)
    expect(result.current.name).toBe('create')
  })
})
