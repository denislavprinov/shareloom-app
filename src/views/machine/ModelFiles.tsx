// This machine's Downloaded models: the model files here, which of this person's looms use them, and Delete behind a confirm.
import { Fragment, useEffect, useRef, useState } from 'react'
import { modelById } from '../../catalogue/catalogue'
import { bytesToGB } from '../../checks/disk'
import { isIpcError } from '../../ipc/commands'
import { announce } from '../common/announce'
import { gbText } from '../common/format'
import { useLooms, type LoomsState } from '../common/LoomsContext'
import { useMachine } from '../common/MachineContext'
import { href } from '../routes'
import { modelRows, type ModelRow } from './modelRows'

const CUDA_PACK = 'engine:cuda'   // the on-demand CUDA engine's download, reported like a model's
const REFUSED = 'Still in use by a loom. Try again in a moment.'

type Progress = LoomsState['progress'][string]

/** A running download's "x of y GB", `size` defaulting to its total; null when none runs. */
function downloading(p: Progress | undefined, sizeGB?: number): { gb: number; text: string } | null {
  const GIB = 2 ** 30   // the CUDA pack isn't a model file: it counts in GiB
  if (!p || p.total <= 0 || p.bytes >= p.total) return null
  const size = sizeGB ?? p.total / GIB
  const done = (size * p.bytes) / p.total
  return { gb: done, text: `${gbText(done)} of ${gbText(size)} GB` }
}

function noteOf({ state, inCatalogue }: ModelRow): string | null {
  if (state === 'downloading') return 'Downloading'
  if (state === 'paused') return 'Download paused'
  if (state === 'partial') return 'Partial download'
  return inCatalogue ? null : 'Not in this version of Shareloom'
}

function questionOf(r: ModelRow): string {
  if (r.state === 'partial') return `Delete this partial download of ${r.name}? A loom that needs it starts over.`
  const model = modelById(r.modelId)
  return model
    ? `Delete ${r.name}? A loom that needs it downloads ${gbText(model.sizeGB)} GB again.`
    : `Delete ${r.name}? This version of Shareloom can’t download it again.`
}

export function ModelFiles({ freeDiskGB }: { freeDiskGB: number }) {
  const { mine, diskUsage, progress, refreshDisk, deleteModel } = useLooms()
  const { reprobe } = useMachine()
  const [open, setOpen] = useState<string | null>(null)   // the model whose confirm is open
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const inFlight = useRef(false)
  const opener = useRef<HTMLButtonElement | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const rows = modelRows({ diskUsage, progress, mine })
  // Closes for good once its row is gone or in use, so it can't reopen by itself when the loom leaves again.
  if (open !== null && !rows.some((r) => r.modelId === open && r.inUseBy.length === 0)) setOpen(null)

  // Mount, and any loom syncing or leaving: the core may have started or finished a file.
  const synced = mine.filter((m) => m.runtime !== null).map((m) => m.loom.id).sort().join(' ')
  useEffect(() => {
    refreshDisk()
  }, [refreshDisk, synced])

  async function remove(r: ModelRow) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setMessage(null)
    try {
      await deleteModel(r.modelId)
      announce(`Deleted ${r.name}`)
    } catch (e) {
      const refused = isIpcError(e) && e.code === 'model/in-use'
      if (!refused) console.warn('Deleting a model failed', e)
      const text = refused ? REFUSED : `Couldn’t delete ${r.name}. Try again.`
      setMessage(text)
      announce(text)
    } finally {
      inFlight.current = false
      setBusy(false)
      setOpen(null)
      void reprobe()
      // The confirm has gone, and the row's own button may be disabled by now.
      heading.current?.focus()
    }
  }

  const total = rows.reduce((n, r) => n + r.bytes, 0)
  // Not a model: shown while it downloads, left out of the total.
  const engine = downloading(progress[CUDA_PACK])
  return (
    <section className="section">
      <div className="section-head">
        <h2 tabIndex={-1} ref={heading}>Downloaded models</h2>
        <span className="hint">They stay on this machine until you delete them.</span>
      </div>
      <div className="table-wrap">
        <table className="disk">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Used by</th>
              <th scope="col" style={{ textAlign: 'right' }}>On disk</th>
              <th scope="col"><span className="sr">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td className="empty" colSpan={4}>No models downloaded yet.</td></tr>}
            {rows.map((r) => {
              const note = noteOf(r)
              const inUse = r.inUseBy.length > 0
              const reasonId = `model-reason-${r.modelId}`
              const confirmId = `model-confirm-${r.modelId}`
              return (
                <Fragment key={r.modelId}>
                  <tr>
                    <th scope="row">{r.name}{note && <small>{note}</small>}</th>
                    <td>
                      {r.looms.length === 0 && <span className="muted">No loom</span>}
                      {r.looms.map((l, i) => (
                        <Fragment key={l.id}>
                          {i > 0 && ', '}
                          <a href={href.loom(l.id)}>{l.name}</a>
                          {l.note && ` (${l.note})`}
                        </Fragment>
                      ))}
                    </td>
                    <td className="size num">{r.sizeText}</td>
                    <td className="disk__action">
                      {inUse && <span className="hint" id={reasonId}>In use by {r.inUseBy.join(', ')}</span>}
                      <button
                        type="button" className="btn btn--glass btn--xs btn--danger" disabled={inUse || busy}
                        aria-describedby={inUse ? reasonId : undefined}
                        aria-expanded={inUse ? undefined : open === r.modelId}
                        aria-controls={inUse ? undefined : confirmId}
                        onClick={(e) => {
                          opener.current = e.currentTarget
                          setOpen((o) => (o === r.modelId ? null : r.modelId))
                        }}
                      >
                        Delete{' '}<span className="sr">{r.name}</span>
                      </button>
                    </td>
                  </tr>
                  {!inUse && (
                    <tr className="disk__confirm" id={confirmId} hidden={open !== r.modelId}>
                      <td colSpan={4}>
                        <div className="confirm">
                          <span>{questionOf(r)}</span>
                          <button
                            type="button" className="btn btn--glass btn--xs"
                            onClick={() => {
                              setOpen(null)
                              opener.current?.focus()
                            }}
                          >
                            Keep
                          </button>
                          <button type="button" className="btn btn--dark btn--xs" disabled={busy} onClick={() => void remove(r)}>
                            {r.state === 'partial' ? 'Delete download' : 'Delete model'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
            {engine && (
              <tr>
                <th scope="row" colSpan={2}>GPU engine</th>
                <td className="size num">{engine.text}</td>
                <td />
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              <td className="muted" style={{ fontWeight: 400 }}>{gbText(freeDiskGB)} GB free</td>
              <td className="size num">{gbText(bytesToGB(total))} GB</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      {message && <p className="hint is-warn">{message}</p>}
    </section>
  )
}
