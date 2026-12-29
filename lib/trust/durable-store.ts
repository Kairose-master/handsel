/** `TrustStorage` over the `TrustStoreDO` Durable Object (durable-object.ts). */
import type { CallGraphEvent } from '@/lib/callgraph/dag'
import type { EscrowHyperedge } from '@/lib/callgraph/hypergraph'
import type { StoredEdge, StoredEvent, StoredMandate, TrustStoreObject } from './durable-object'
import type { MandateRow, NewMandate, TrustStorage } from './storage'

/** What a stub offers: every method of the object, asynchronously. */
export type DurableTrustStub = {
  [K in keyof TrustStoreObject]: TrustStoreObject[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<R> : never
}
/** The part of Cloudflare's DurableObjectNamespace used here. */
export interface DurableTrustNamespace {
  idFromName(name: string): unknown
  get(id: unknown): DurableTrustStub
}

/** Each lost race means another registration under the same root succeeded. */
const MAX_ATTEMPTS = 16

const toMandate = (row: StoredMandate): MandateRow => ({
  ...row,
  mandateType: row.mandateType as MandateRow['mandateType'],
  scopeTools: JSON.parse(row.scopeTools),
  issuedAt: new Date(row.issuedAt),
  expiresAt: new Date(row.expiresAt),
  revokedAt: row.revokedAt === null ? null : new Date(row.revokedAt),
  createdAt: new Date(row.createdAt),
})
const fromMandate = (m: NewMandate) => ({
  ...m,
  scopeTools: JSON.stringify(m.scopeTools),
  issuedAt: m.issuedAt.getTime(),
  expiresAt: m.expiresAt.getTime(),
})
const toEvent = (row: StoredEvent): CallGraphEvent => ({
  ...row,
  parentHashes: JSON.parse(row.parentHashes),
  ifcLabel: row.ifcLabel as CallGraphEvent['ifcLabel'],
  metadata: row.metadata === null ? null : JSON.parse(row.metadata),
  createdAt: new Date(row.createdAt),
})
const toEdge = (row: StoredEdge): EscrowHyperedge => ({
  ...row,
  mode: row.mode as EscrowHyperedge['mode'],
  createdAt: new Date(row.createdAt),
  updatedAt: new Date(row.updatedAt),
})

export function durableTrustStorage(stub: DurableTrustStub): TrustStorage {
  return {
    mandates: {
      list: async (filter, limit) => (await stub.mandates(filter, limit)).map(toMandate),
      async chain(id, max) {
        const { chain, complete } = await stub.mandateChain(id, max)
        return { chain: chain.map(toMandate), complete }
      },
      async insert(mandate) {
        const { row } = await stub.insertMandate(fromMandate(mandate))
        return row && toMandate(row)
      },
      async insertUnder(parentId, max, decide) {
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          const { chain, complete, spent, version } = await stub.mandateBudget(parentId, max)
          const spentOf = new Map(chain.map((m, i) => [m.id, spent[i]]))
          const decision = await decide(complete ? chain.map(toMandate) : null, async (m) => spentOf.get(m.id) ?? NaN)
          if ('code' in decision) return decision
          const { changed, row } = await stub.insertMandate(fromMandate(decision), { parentId, max, version })
          if (!changed) return row && toMandate(row)
        }
        throw new Error('Mandate chain is under too much contention')
      },
      async revoke(id) {
        const row = await stub.revokeMandate(id)
        return row && toMandate(row)
      },
    },
    receipts: {
      async get(id) {
        const row = await stub.receipt(id)
        return row && { ...row, issuedAt: new Date(row.issuedAt), createdAt: new Date(row.createdAt) }
      },
      insert: async (receipt) => stub.insertReceipt({ ...receipt, issuedAt: receipt.issuedAt.getTime() }),
    },
    callGraph: {
      insert: async (event) =>
        stub.insertEvent({
          ...event,
          parentHashes: JSON.stringify(event.parentHashes),
          metadata: event.metadata ? JSON.stringify(event.metadata) : null,
          createdAt: (event.createdAt ?? new Date()).getTime(),
        }),
      find: async (taskId, eventHashes) => (await stub.events(taskId, [...eventHashes])).map(toEvent),
      listByTask: async (taskId) => (await stub.eventsOf(taskId)).map(toEvent),
    },
    hyperedges: {
      insert: async (edge) => stub.insertEdge({ ...edge, createdAt: edge.createdAt.getTime(), updatedAt: edge.updatedAt.getTime() }),
      async get(edgeId) {
        const row = await stub.edge(edgeId)
        return row && toEdge(row)
      },
      listByTask: async (taskId) => (await stub.edgesOf(taskId)).map(toEdge),
      replace: async (previous, next) => {
        const { edgeId, workerId, evaluatorId, status } = previous
        return stub.replaceEdge(
          { edgeId, workerId, evaluatorId, status },
          { edgeId, workerId: next.workerId, evaluatorId: next.evaluatorId, status: next.status, updatedAt: next.updatedAt.getTime() },
        )
      },
      remove: async (edgeId) => stub.removeEdge(edgeId),
    },
  }
}
