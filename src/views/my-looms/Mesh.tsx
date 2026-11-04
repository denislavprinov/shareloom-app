import { threadOf } from '../../components/art'
import { DotNumeral } from '../../components/DotNumeral'
import { DotProgress } from '../../components/DotProgress'

interface MeshProps {
  modelId: string
  name: string
  pct: number
  detail: string
}

/** The canvas draws 34, which at 8 px each run 10 px past the padding of the 300 px column. */
const DOTS = 32

/** A download in progress, in its model's thread. */
export function Mesh({ modelId, name, pct, detail }: MeshProps) {
  const thread = threadOf(modelId)
  return (
    <article className={thread === null ? 'mesh' : `mesh t${thread}`}>
      <h2 className="two"><span>Downloading</span>{' '}<span>{name}</span></h2>
      <div className="mesh__c"><DotNumeral value={pct} unit="%" size="l" /></div>
      <DotProgress value={pct} max={100} dots={DOTS} />
      <p className="hint">{detail}</p>
    </article>
  )
}
