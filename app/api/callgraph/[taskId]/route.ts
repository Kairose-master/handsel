import { describeError } from '@/lib/db/describe-error'
import { verifyDagIntegrity, type CallGraphEvent } from '@/lib/callgraph/dag'
import { hyperedgeViolations, listHyperedgesByTask, type EscrowHyperedge } from '@/lib/callgraph/hypergraph'
import { trustStorage } from '@/lib/trust/storage'

const HEADERS = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' }

/**
 * GET /api/callgraph/:taskId — the task's events, whether they hold together,
 * and its escrow. Public. `integrity` covers both layers and can be recomputed
 * from this response with `verifyDagIntegrity`. Event metadata is left out: it
 * is outside the hash, and nobody reviewed it for publication.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await params
  let events: CallGraphEvent[]
  let edges: EscrowHyperedge[]
  try {
    const { callGraph, hyperedges } = await trustStorage()
    ;[events, edges] = await Promise.all([
      callGraph.listByTask(taskId),
      listHyperedgesByTask(hyperedges, taskId),
    ])
  } catch (error) {
    console.error('[callgraph] read failed', describeError(error))
    return Response.json({ error: 'Call graph store unavailable' }, { status: 503, headers: HEADERS })
  }
  if (events.length === 0 && edges.length === 0) {
    return Response.json({ error: 'No call graph for this task' }, { status: 404, headers: HEADERS })
  }

  const errors = [...verifyDagIntegrity(events).errors, ...edges.flatMap(hyperedgeViolations).map((e) => `hyperedge: ${e}`)]
  if (edges.length > 1) errors.push('hyperedge: task has more than one escrow')
  return Response.json(
    {
      taskId,
      events: events.map(({ metadata: _metadata, ...event }) => event),
      integrity: { valid: errors.length === 0, errors },
      hyperedge: edges[0] ?? null,
    },
    { headers: HEADERS },
  )
}
