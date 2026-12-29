/**
 * Information-flow control — a label that follows data from where it came
 * from to where it is about to be used.
 *
 *   trusted_system  <  user_approved  <  untrusted_data
 *
 * Joining is sticky: anything derived from untrusted data is untrusted. The
 * only way down is `approveTainted`, which records who approved it.
 *
 * What this does NOT do: labels are a discipline, not a sandbox. Code that
 * reads `.value` and re-tags it has left the lattice, and a label received
 * over the wire is only as good as the signature around it.
 */
const RANK = { trusted_system: 0, user_approved: 1, untrusted_data: 2 } as const

export type TaintLabel = keyof typeof RANK

export interface TaintedValue<T> {
  readonly value: T
  readonly label: TaintLabel
  /** Where it came from, oldest first. */
  readonly provenance: readonly string[]
}

export class TaintViolationError extends Error {
  override readonly name = 'TaintViolationError'
}

/** An unknown label is an error, never a default: guessing would fail open. */
function rankOf(label: TaintLabel): number {
  if (!Object.hasOwn(RANK, label)) throw new TaintViolationError(`unknown taint label: ${String(label)}`)
  return RANK[label]
}

export function tagValue<T>(value: T, label: TaintLabel, provenance: string | readonly string[] = []): TaintedValue<T> {
  rankOf(label)
  return Object.freeze({ value, label, provenance: Object.freeze(typeof provenance === 'string' ? [provenance] : [...provenance]) })
}

/** Least upper bound: the less trusted label wins. */
export function joinLabels(a: TaintLabel, b: TaintLabel): TaintLabel {
  return rankOf(a) >= rankOf(b) ? a : b
}

/** Transform the value, keep the label. If `fn` closes over another tainted
 *  value, join that label in yourself; it is invisible from here. */
export function mapTainted<T, U>(tv: TaintedValue<T>, fn: (value: T) => U): TaintedValue<U> {
  return tagValue(fn(tv.value), tv.label, tv.provenance)
}

/** Explicit user approval of this value. `approvalRef` names the evidence (a
 *  mandate id, a receipt id) and is appended to the provenance. */
export function approveTainted<T>(tv: TaintedValue<T>, approvalRef: string): TaintedValue<T> {
  if (typeof approvalRef !== 'string' || !approvalRef.trim()) throw new TaintViolationError('approval requires a reference to its evidence')
  const label = rankOf(tv.label) > RANK.user_approved ? 'user_approved' : tv.label
  return tagValue(tv.value, label, [...tv.provenance, `approved:${approvalRef}`])
}

/** Gate in front of a sink. Returns the raw value so the checked value is the
 *  one used; throws unless the label is explicitly listed. */
export function assertSafeForSink<T>(tv: TaintedValue<T>, allowedLabels: readonly TaintLabel[]): T {
  rankOf(tv?.label)
  if (!allowedLabels.includes(tv.label)) {
    const from = tv.provenance?.length ? ` (from ${tv.provenance.join(' → ')})` : ''
    throw new TaintViolationError(`${tv.label} value${from} refused: sink accepts ${allowedLabels.join(', ') || 'nothing'}`)
  }
  return tv.value
}
