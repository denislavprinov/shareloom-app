import type { User } from 'firebase/auth'

/** The name to show for a person: their display name, else their email's local part, else "Member". */
export function displayNameOf(user: Pick<User, 'displayName' | 'email'>): string {
  return user.displayName || user.email?.split('@')[0] || 'Member'
}

/** Up to two initials, from the first two words of `name`; "?" when it has none. */
export function initialsOf(name: string): string {
  const words = name.split(/\s+/).filter(Boolean).slice(0, 2)
  if (words.length === 0) return '?'
  return words.map((word) => Array.from(word)[0].toUpperCase()).join('')
}
