import { SignInScreen } from './auth/SignInScreen'
import { useAuthUser } from './auth/useAuthUser'
import { SignedInShell } from './shell/SignedInShell'

export default function App() {
  const user = useAuthUser()
  // Blank while Firebase restores the session, so a signed-in person never sees the form flash.
  if (user === undefined) return <div className="signin-page" />
  if (user === null) return <SignInScreen />
  return <SignedInShell user={user} />
}
