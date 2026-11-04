/** One dot per seat, the taken ones lit. */
export function Seats({ count, cap, dark }: { count: number; cap: number; dark?: boolean }) {
  return (
    <span className={dark ? 'seats seats--dark' : 'seats'} role="img" aria-label={`${count} of ${cap} seats taken`}>
      {Array.from({ length: cap }, (_, i) => <i key={i} className={i < count ? 'on' : undefined} />)}
    </span>
  )
}
