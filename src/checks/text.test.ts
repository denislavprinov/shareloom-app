import { expect, it } from 'vitest'
import { orList, osName } from './text'

it('osName and orList', () => {
  expect(orList(['macOS', 'Windows'])).toBe('macOS or Windows'); expect(orList(['macOS', 'Windows', 'Linux'])).toBe('macOS, Windows or Linux')
  expect(orList(['macOS'])).toBe('macOS'); expect(orList([])).toBe('')
  expect([osName('macos'), osName('windows'), osName('linux')]).toEqual(['macOS', 'Windows', 'Linux'])
})
