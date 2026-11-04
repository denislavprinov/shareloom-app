import { artUrl } from '../components/art'
import { AuthForm } from './AuthForm'

/** Signed out: the two columns on the sign-in art. */
export function SignInScreen() {
  return (
    <section className="signin">
      <img className="signin__art" src={artUrl('signin')} alt="" />
      <div className="signin__scrim" />
      <AuthForm />
    </section>
  )
}
