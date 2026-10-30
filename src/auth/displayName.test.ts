import { expect, it } from 'vitest'
import { displayNameOf, initialsOf } from './displayName'

it.each([
  [{ displayName: 'Mira Lindqvist', email: 'm@x.io' }, 'Mira Lindqvist'],
  [{ displayName: null, email: 'mira@x.io' }, 'mira'],
  [{ displayName: null, email: null }, 'Member'],
])('displayNameOf(%j) = %s', (user, name) => expect(displayNameOf(user)).toBe(name))

it.each([
  ['Mira Lindqvist', 'ML'],
  ['mira', 'M'],
  ['Ana María de la Cruz', 'AM'],
  ['', '?'],
])('initialsOf(%j) = %s', (name, initials) => expect(initialsOf(name)).toBe(initials))
