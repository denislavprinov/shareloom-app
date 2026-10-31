import { useId, useRef, useState, type FormEvent } from 'react'
import { normaliseLoomId } from '../../checks/loomId'
import { getLoom } from '../../data/looms'
import { go } from '../../shell/router'
import { Hint } from '../common/Hint'
import { useLooms } from '../common/LoomsContext'
import { href } from '../routes'

const BAD_FORMAT = 'IDs look like LM-7K3Q-92XD'

/** The Discover header's form: a loom ID, typed loosely, opens the loom (a member) or its join check. */
export function JoinById() {
  const { roleIn } = useLooms()
  const [value, setValue] = useState('')
  const [msg, setMsg] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [looking, setLooking] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const inputId = useId()
  const msgId = useId()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (looking) return
    const id = normaliseLoomId(value)
    if (id === null) {
      setInvalid(true)
      setMsg(BAD_FORMAT)
      input.current?.focus()
      return
    }
    if (roleIn(id)) {
      go(href.loom(id))
      return
    }
    setLooking(true)
    try {
      const loom = await getLoom(id)
      if (!loom) setMsg('No loom with that ID.')
      else if (loom.status === 'closed') setMsg('That loom is closed.')
      else go(href.joinCheck(id))
    } catch (err) {
      console.warn('Looking up a loom ID failed', err)
      setMsg('Couldn’t look that up. Try again.')
    } finally {
      setLooking(false)
    }
  }

  return (
    <form className="join-id" noValidate onSubmit={submit}>
      <div className="join-id__field">
        <label className="sr" htmlFor={inputId}>Loom ID</label>
        <input
          ref={input} className="input input--sm mono" id={inputId} placeholder="LM-XXXX-XXXX" autoComplete="off" spellCheck={false}
          aria-describedby={msgId} aria-invalid={invalid || undefined} value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setInvalid(false)
            setMsg('')
          }}
        />
        <p className="field-msg" id={msgId} role="status">{msg}</p>
      </div>
      <button className="btn btn--dark btn--sm" type="submit" disabled={looking}>Join with ID</button>
      <Hint about="joining with an ID">Private looms aren’t listed. Ask the owner for the ID.</Hint>
    </form>
  )
}
