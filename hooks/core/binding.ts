export type Execution = { sequence: number; turnId?: string; lost?: true; endSequence?: number }
type SavedBinding = {
  next: number
  acknowledged: number
  lastTurnSequence?: number
  execution?: Execution
}

/** Check a saved binding's turn sequences before use, without mutating persisted data. */
export function restoreBinding<T extends SavedBinding>(previous: T): T {
  const binding = structuredClone(previous)
  const validSequence = (sequence: unknown): sequence is number =>
    Number.isSafeInteger(sequence) && Number(sequence) > 0 && Number(sequence) < binding.next
  if (binding.lastTurnSequence !== undefined && !validSequence(binding.lastTurnSequence))
    throw new Error('Invalid saved turn sequence; preserve the outbox and producer state')
  if (!Number.isSafeInteger(binding.acknowledged) || binding.acknowledged < 0 || binding.acknowledged >= binding.next)
    throw new Error('Invalid saved acknowledged sequence; preserve the outbox and producer state')
  const execution = binding.execution
  if (execution && (!validSequence(execution.sequence) ||
      (execution.turnId !== undefined && (typeof execution.turnId !== 'string' || !execution.turnId)) ||
      (execution.endSequence !== undefined && (!validSequence(execution.endSequence) || execution.endSequence <= execution.sequence))))
    throw new Error('Invalid saved execution; preserve the outbox and producer state')
  return binding
}

/** How many staged records Delta has not acknowledged: those after `acknowledged` and before `next`. */
export function pendingCount(binding: { next: number; acknowledged: number }): number {
  return binding.next - 1 - binding.acknowledged
}

/**
 * A saved binding as this version keeps it. An earlier version listed each unacknowledged record's
 * outbox files in `pending`. Those were always the records just before `next`, so their count gives
 * the last acknowledged sequence.
 */
export function withAcknowledged<T extends { next: number; acknowledged: number }>(saved: T): T {
  // The type is this version's; what an earlier one saved has `pending` in place of `acknowledged`.
  const pending = (saved as { pending?: unknown }).pending
  if (!Array.isArray(pending)) return saved
  const binding = { ...saved, acknowledged: saved.next - 1 - pending.length }
  delete (binding as { pending?: unknown }).pending
  return binding
}
