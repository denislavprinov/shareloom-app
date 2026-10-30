import { onAuthStateChanged, type User } from 'firebase/auth'
import { useEffect, useState } from 'react'
import { auth, isFirebaseConfigured } from '../lib/firebase'

/** `undefined` while Firebase restores the session, then the user or `null`. */
export function useAuthUser(): User | null | undefined {
  const [user, setUser] = useState<User | null | undefined>(isFirebaseConfigured ? undefined : null)
  useEffect(() => (isFirebaseConfigured ? onAuthStateChanged(auth, setUser) : undefined), [])
  return user
}
