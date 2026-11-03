import { useEffect, useRef, useState } from 'react'
import { Icon } from '../../components/Icon'
import { announce } from './announce'

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // The webview can refuse the async clipboard; fall back to a selected textarea.
    try {
      const ta = Object.assign(document.createElement('textarea'), { value: text })
      ta.setAttribute('readonly', '')
      ta.style.cssText = 'position:fixed;opacity:0'
      document.body.append(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch {
      return false
    }
  }
}

/** A glass Copy button: reads Copied (or Failed) for 1.6 s and announces the result. `what` names it for screen readers. */
export function CopyButton({ text, what, size = 'sm' }: { text: string; what: string; size?: 'sm' | 'xs' }) {
  const [label, setLabel] = useState<'Copy' | 'Copied' | 'Failed'>('Copy')
  const timer = useRef(0)

  useEffect(() => () => clearTimeout(timer.current), [])

  const copy = async () => {
    const ok = await writeClipboard(text)
    setLabel(ok ? 'Copied' : 'Failed')
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setLabel('Copy'), 1600)
    announce(ok ? 'Copied' : 'Couldn’t copy. Select the text and copy it instead.')
  }

  return (
    <button type="button" className={`btn btn--glass btn--${size} btn--s`} onClick={() => void copy()}>
      <Icon name="copy" size={14} />
      <span className="lbl">{label}</span>
      {/* The space sits outside the hidden span, so the accessible name reads "Copy loom ID". */}
      {' '}<span className="sr">{what}</span>
    </button>
  )
}
