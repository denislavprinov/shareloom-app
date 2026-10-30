export const LOOM_ID_RE = /^LM-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const defaultRandomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n))

// 32 characters, so `byte & 31` picks one with no modulo bias.
export function generateLoomId(randomBytes: (n: number) => Uint8Array = defaultRandomBytes): string {
  const chars = Array.from(randomBytes(8), (byte) => CROCKFORD[byte & 31]).join('')
  return `LM-${chars.slice(0, 4)}-${chars.slice(4)}`
}

export function isLoomId(s: string): boolean {
  return LOOM_ID_RE.test(s)
}

const LOOKALIKES: Record<string, string> = { O: '0', I: '1', L: '1' }

// Accepts an ID as people type or paste it: any case, spaces, newlines, `_` or no dashes,
// with or without `LM`, and O/I/L for 0/1. Anything else gives null.
export function normaliseLoomId(input: string): string | null {
  let s = input.trim().toUpperCase().replace(/[\s_-]/g, '')
  if (s.length === 10 && s.startsWith('LM')) s = s.slice(2)
  if (s.length !== 8) return null
  s = s.replace(/[OIL]/g, (c) => LOOKALIKES[c])
  for (const c of s) if (!CROCKFORD.includes(c)) return null
  return `LM-${s.slice(0, 4)}-${s.slice(4)}`
}

// The LAN beacon key for a private loom: hex(sha256(loomId))[0..16].
export async function loomKey(loomId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(loomId))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16)
}
