import { Icon } from '../components/Icon'
import { useLooms } from '../views/common/LoomsContext'
import { restartToUpdate } from './updater'
import { useUpdater } from './useUpdater'

const restart = () => {
  void restartToUpdate()
}

/**
 * The sidebar's chip for a downloaded update, shown only while it is ready. In a top bar (section 14) the icon
 * button replaces it; jsdom loads no CSS, so tests see both.
 */
export function UpdateChip() {
  const state = useUpdater()
  if (state.kind !== 'ready') return null
  return <ReadyChip version={state.version} />
}

/** Reads the looms only when ready, so the chip mounts outside a LoomsProvider while idle. */
function ReadyChip({ version }: { version: string }) {
  const { mine } = useLooms()
  const pauses = mine.some((l) => l.runtime?.state === 'serving' || l.runtime?.state === 'loading')
  return (
    <div className="update-chip">
      <div className="update-chip__full glass glass--chip">
        <b>{`Version ${version} is ready`}</b>
        {pauses && <p className="hint">Your looms pause while Shareloom restarts.</p>}
        <button type="button" className="btn btn--glass btn--sm" onClick={restart}>
          Restart to update
        </button>
      </div>
      <button
        type="button"
        className="btn btn--glass btn--sm btn--icon update-chip__icon"
        aria-label={`Restart to update to version ${version}`}
        onClick={restart}
      >
        <Icon name="refresh" size={16} />
      </button>
    </div>
  )
}
