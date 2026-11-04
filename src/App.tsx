import { SignInScreen } from './auth/SignInScreen'
import { useAuthUser } from './auth/useAuthUser'
import { SignedInShell } from './shell/SignedInShell'

export default function App() {
  const user = useAuthUser()
  // Blank while Firebase restores the session, so a signed-in person never sees the form flash.
  if (user === undefined) return <div className="app"><div className="signin" /></div>
  if (user === null) return <div className="app"><SignInScreen /></div>
  return <SignedInShell user={user} />
}
