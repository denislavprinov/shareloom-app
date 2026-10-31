import { expect, it } from 'vitest'
import { isSplit, layoutOf } from './layout'

it('layoutOf defaults by network', () => {
  expect(layoutOf({ network: 'internet' })).toBe('copies')
  expect(layoutOf({ network: 'lan' })).toBe('split')
  expect(layoutOf({ network: 'internet', layout: 'split' })).toBe('split')
  expect(layoutOf({ network: 'lan', layout: 'copies' })).toBe('split')   // lan always splits
})

it('isSplit is lan or split', () => {
  expect(isSplit({ network: 'lan', layout: 'split' })).toBe(true)
  expect(isSplit({ network: 'internet', layout: 'split' })).toBe(true)
  expect(isSplit({ network: 'internet', layout: 'copies' })).toBe(false)
})
