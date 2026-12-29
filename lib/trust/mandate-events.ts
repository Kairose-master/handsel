/** Call-graph events for the life of a mandate. */
import { emitCallGraphEvent } from '@/lib/callgraph/writer'
import type { MandateRow } from './storage'

/**
 * Recorded in the mandate's own graph and in its parent's, so that
 * GET /api/callgraph/:mandateId answers for either: a parent's graph shows what
 * was delegated or charged under it.
 */
export async function emitMandateEvent(eventType: 'mandate.registered' | 'mandate.revoked', mandate: MandateRow, actorId: string): Promise<void> {
  const payload = {
    mandateId: mandate.id,
    mandateType: mandate.mandateType,
    parentMandateId: mandate.parentMandateId,
    // Commits to every signed field.
    signature: mandate.signature,
    revokedAt: mandate.revokedAt?.getTime() ?? null,
  }
  const graphs = mandate.parentMandateId ? [mandate.id, mandate.parentMandateId] : [mandate.id]
  // A verified signature stands behind each of these.
  await Promise.all(graphs.map((taskId) => emitCallGraphEvent({ taskId, eventType, actorId, payload, ifcLabel: 'user_approved' })))
}
