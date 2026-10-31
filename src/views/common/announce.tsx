// The app's one live region. React renders it empty and never touches its text; `announce` writes it.

/** Mounted once, beside the shell. */
export function Announcer() {
  return <div className="sr" id="announcer" aria-live="polite" />
}

/** Reads `text` out through the live region. Cleared first, so the same text twice is read twice. */
// oxlint-disable-next-line react/only-export-components
export function announce(text: string): void {
  const region = document.getElementById('announcer')
  if (!region) return
  region.textContent = ''
  requestAnimationFrame(() => {
    region.textContent = text
  })
}
