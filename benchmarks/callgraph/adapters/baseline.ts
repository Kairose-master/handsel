/**
 * Baseline: lib/callgraph as it is, over the SQL that TrustStoreDO runs.
 *
 * The structure stores only a hash of each payload. The payload is kept in
 * `metadata`, which the hash does not cover, so answers read from there are
 * marked `annotation`.
 */
import { GET as callgraphRoute } from '@/app/api/callgraph/[taskId]/route'
import { appendCallGraphEvent, CallGraphError, computeEventHash, verifyDagIntegrity, type CallGraphEvent, type CallGraphStore } from '@/lib/callgraph/dag'
import { createHyperedge, hyperedgeIdFor, HypergraphInvariantError, hyperedgeViolations, updateHyperedge, type EscrowStatus, type HyperedgeStore } from '@/lib/callgraph/hypergraph'
import { trustStoreObject } from '@/lib/trust/durable-object'
import { durableTrustStorage, type DurableTrustStub } from '@/lib/trust/durable-store'
import { hashCanonical } from '@/lib/trust/envelope'
import type { TrustStorage } from '@/lib/trust/storage'
import { toOcel } from '../mining'
import { Database } from '../sqlite'
import type { Adapter, Answer, ApplyResult, Attempt, Concept, Snapshot, TamperId } from '../types'
import { activityOf, contentOf, ids, lastPhase, relationsOf, sorted, type Op } from '../workload'

const StoreObject = trustStoreObject(class {
  constructor(..._: unknown[]) {}
})
const CONTEXT = Symbol.for('__cloudflare-context__')

type Row = { event_hash: string; task_id: string; event_type: string; actor_id: string; parent_hashes: string; payload_hash: string; receipt_id: string | null; ifc_label: string; metadata: string; created_at: number }
type Note = Op & { opId: string }

export class BaselineAdapter implements Adapter {
  readonly id = 'baseline'
  readonly concepts = new Set<Concept>(['receipt', 'payee', 'escrow'])
  readonly db: Database
  /** The production storage object; the lib/trust reference column uses it too. */
  readonly storage: TrustStorage
  readonly #stub: DurableTrustStub
  /** A real writer holds the hash it was just given. */
  readonly #hashes = new Map<string, string>()

  /** `indexed` adds what production does not have: indexes on three metadata fields. The hashes and the API stay as they are. */
  constructor(path?: string, indexed = false) {
    this.db = new Database(path)
    const sql = {
      exec: (text: string, ...values: (string | number | null)[]) => {
        const rows = this.db.all<Record<string, unknown>>(text, ...values)
        return { toArray: () => rows }
      },
    }
    // The object answers synchronously here; over RPC each call would also cost a round trip.
    this.#stub = new StoreObject({ storage: { sql } }, {}) as unknown as DurableTrustStub
    this.storage = durableTrustStorage(this.#stub)
    if (indexed) {
      for (const field of ['mandateId', 'parentMandateId', 'output']) {
        this.db.raw.exec(`CREATE INDEX call_graph_events_${field} ON call_graph_events (json_extract(metadata, '$.${field}')) WHERE json_extract(metadata, '$.${field}') IS NOT NULL`)
      }
    }
  }

  /** The library stamps rows with the wall clock; the workload has its own. */
  #clocked(ts: number): { events: CallGraphStore; edges: HyperedgeStore } {
    const { callGraph, hyperedges } = this.storage
    const now = new Date(ts)
    return {
      events: { ...callGraph, insert: (e) => callGraph.insert({ ...e, createdAt: now }) },
      edges: {
        ...hyperedges,
        insert: (e) => hyperedges.insert({ ...e, createdAt: now, updatedAt: now }),
        replace: (previous, next) => hyperedges.replace(previous, { ...next, updatedAt: now }),
      },
    }
  }

  async apply(op: Op): Promise<ApplyResult> {
    const { events, edges } = this.#clocked(op.ts)
    const update = (status: EscrowStatus, workerId?: string) => updateHyperedge(edges, hyperedgeIdFor(op.taskId), { status, workerId })
    if (op.kind === 'deposit') {
      await createHyperedge(edges, {
        taskId: op.taskId, escrowAddress: `0x${'0'.repeat(40)}`, chainId: 31337, mode: 'independent_evaluator', requesterId: op.requester!, workerId: op.payee,
        evaluatorId: op.evaluator, bountyMicroUsdc: op.amount!, specHash: hashCanonical(op.taskId), status: 'accepted', challengeWindowSec: 0,
      })
    }
    if (op.kind === 'settle') await update('completed', op.payee)
    if (op.kind === 'refund') await update('refunded')

    const content = contentOf(op)
    let inserted = false
    const event = await appendCallGraphEvent(
      { ...events, insert: async (e) => (inserted = await events.insert(e)) },
      {
        taskId: op.taskId, eventType: activityOf(op), actorId: op.actor, ifcLabel: op.label, receiptId: op.receiptId ?? null,
        parentHashes: op.causes.map((c) => this.#hashes.get(c) ?? hashCanonical(c)), payload: content, metadata: { opId: op.id, ...content },
      },
    )
    this.#hashes.set(op.id, event.eventHash)
    return inserted ? 'accepted' : 'duplicate'
  }

  async race(a: Op, b: Op): Promise<[Attempt, Attempt]> {
    // The library awaits between its read and its write, so these interleave by themselves.
    const attempt = async (op: Op): Promise<Attempt> => this.apply(op).catch((error) => {
      if (isRefusal(error)) return 'blocked'
      throw error
    })
    return Promise.all([attempt(a), attempt(b)])
  }

  /** The checks the route runs, over every task. */
  async verify() {
    const tasks = this.db.all<{ id: string }>('SELECT task_id AS id FROM call_graph_events UNION SELECT task_id FROM escrow_hyperedges')
    const problems: string[] = []
    for (const { id } of tasks) {
      const edges = await this.storage.hyperedges.listByTask(id)
      problems.push(...verifyDagIntegrity(await this.storage.callGraph.listByTask(id)).errors, ...edges.flatMap(hyperedgeViolations))
      if (edges.length > 1) problems.push(`${id}: more than one escrow`)
    }
    return problems
  }

  // ── tampering ────────────────────────────────────────────────────────────

  #row(opId: string) {
    return this.db.get<Row>(`SELECT * FROM call_graph_events WHERE json_extract(metadata, '$.opId') = ?`, opId)!
  }
  #set(opId: string, column: keyof Row, value: string | number) {
    this.db.run(`UPDATE call_graph_events SET ${column} = ? WHERE json_extract(metadata, '$.opId') = ?`, value, opId)
  }
  /** Rename every event of the task after its current content, parents first. */
  #rehash(taskId: string) {
    const rows = this.db.all<Row>('SELECT * FROM call_graph_events WHERE task_id = ? ORDER BY created_at', taskId)
    const renamed = new Map<string, string>()
    for (const row of rows) {
      const parentHashes = (JSON.parse(row.parent_hashes) as string[]).map((h) => renamed.get(h) ?? h).sort()
      const hash = computeEventHash({
        taskId, eventType: row.event_type, actorId: row.actor_id, parentHashes, payloadHash: row.payload_hash, receiptId: row.receipt_id, ifcLabel: row.ifc_label as CallGraphEvent['ifcLabel'],
      })
      renamed.set(row.event_hash, hash)
      this.db.run('UPDATE call_graph_events SET event_hash = ?, parent_hashes = ? WHERE event_hash = ?', hash, JSON.stringify(parentHashes), row.event_hash)
    }
  }
  tamper(id: TamperId): boolean {
    const { t1 } = ids(0)
    const [deposit, receipt, settle] = ['deposit', 'receipt', 'settle'].map((n) => `${t1}/${n}`)
    const setAmount = () => {
      const note = { ...JSON.parse(this.#row(deposit).metadata), amount: 1_100_000 }
      this.#set(deposit, 'metadata', JSON.stringify(note))
      this.db.run('UPDATE escrow_hyperedges SET bounty_micro_usdc = 1100000 WHERE edge_id = ?', hyperedgeIdFor(t1))
      const { opId: _opId, ...payload } = note
      return hashCanonical(payload)
    }
    switch (id) {
      case 'M1a': this.#set(deposit, 'actor_id', 'mallory'); break
      case 'M1b': setAmount(); break
      case 'M2a': this.#set(deposit, 'actor_id', 'mallory'); this.#rehash(t1); break
      case 'M2b': this.#set(deposit, 'payload_hash', setAmount()); this.#rehash(t1); break
      case 'M3a': this.db.run('DELETE FROM call_graph_events WHERE event_hash = ?', this.#row(receipt).event_hash); break
      case 'M3b': this.#set(receipt, 'parent_hashes', JSON.stringify(JSON.parse(this.#row(receipt).parent_hashes).slice(1))); break
      case 'M4': this.db.run('DELETE FROM call_graph_events WHERE event_hash = ?', this.#row(settle).event_hash); break
      case 'M5': {
        const [a, b] = [this.#row(deposit).created_at, this.#row(settle).created_at]
        this.#set(deposit, 'created_at', b)
        this.#set(settle, 'created_at', a)
        break
      }
      case 'M6a': this.#set(settle, 'parent_hashes', JSON.stringify([this.#row(deposit).event_hash])); break
      case 'M6b': this.#set(receipt, 'ifc_label', 'trusted_system'); break
      case 'M7': break
    }
    return true
  }

  // ── queries ──────────────────────────────────────────────────────────────

  async timeline(taskId: string) {
    const [events, [edge]] = await Promise.all([this.storage.callGraph.listByTask(taskId), this.storage.hyperedges.listByTask(taskId)])
    const final = { completed: 'settled', refunded: 'refunded' }[edge?.status ?? '']
    return {
      basis: 'native' as const,
      value: {
        timeline: events.map((e) => ({ ts: e.createdAt!.getTime(), type: e.eventType, actor: e.actorId })),
        state: final ?? lastPhase(events.map((e) => e.eventType)),
      },
    }
  }

  /** Mandates have no column, so finding a tree reads the metadata of every event. */
  #tree = `WITH RECURSIVE tree(id) AS (
      SELECT ? UNION SELECT json_extract(e.metadata, '$.mandateId') FROM tree CROSS JOIN call_graph_events e ON json_extract(e.metadata, '$.parentMandateId') = tree.id)`

  async sharing(root: string) {
    const rows = this.db.all<{ task: string; op: string }>(
      `${this.#tree} SELECT task_id AS task, json_extract(metadata, '$.opId') AS op FROM call_graph_events WHERE json_extract(metadata, '$.mandateId') IN (SELECT id FROM tree)`, root)
    return { basis: 'annotation' as const, value: { tasks: sorted(rows.map((r) => r.task)), events: sorted(rows.map((r) => r.op)) } }
  }
  async totals(root: string) {
    const rows = this.db.all<{ type: string; total: number }>(
      `${this.#tree}, held(task) AS (SELECT task_id FROM call_graph_events WHERE event_type = 'deposit' AND json_extract(metadata, '$.mandateId') IN (SELECT id FROM tree))
       SELECT e.event_type AS type, sum(json_extract(e.metadata, '$.amount')) AS total FROM held CROSS JOIN call_graph_events e ON e.task_id = held.task
       WHERE e.event_type IN ('settle', 'refund') GROUP BY e.event_type`, root)
    const of = (type: string) => rows.find((r) => r.type === type)?.total ?? 0
    return { basis: 'annotation' as const, value: { settled: of('settle'), refunded: of('refund') } }
  }
  /** Parent hashes give the causing EVENTS natively. Which data went in is only in the metadata. */
  async lineage(dataId: string) {
    const rows = this.db.all<{ id: string }>(
      `WITH RECURSIVE up(id) AS (
         SELECT ? UNION SELECT i.value FROM up CROSS JOIN call_graph_events e ON json_extract(e.metadata, '$.output') = up.id CROSS JOIN json_each(e.metadata, '$.inputs') i)
       SELECT id FROM up`, dataId)
    return { basis: 'annotation' as const, value: sorted(rows.map((r) => r.id)) }
  }
  async illegalCalls() {
    const notes = this.db.all<{ metadata: string; ts: number }>('SELECT metadata, created_at AS ts FROM call_graph_events ORDER BY created_at').map((r) => ({ ...(JSON.parse(r.metadata) as Note), ts: r.ts }))
    const parents = new Map<string, string | undefined>()
    const revoked = new Set<string>()
    const illegal: string[] = []
    for (const n of notes) {
      if (n.kind === 'delegate') parents.set(n.mandateId!, n.parentMandateId)
      if (n.kind === 'revoke') revoked.add(n.mandateId!)
      if (n.kind !== 'call') continue
      let ok = !!n.mandateId
      for (let m: string | undefined = n.mandateId ?? undefined; m; m = parents.get(m)) if (!parents.has(m) || revoked.has(m)) ok = false
      if (!ok) illegal.push(n.opId)
    }
    return { basis: 'annotation' as const, value: sorted(illegal) }
  }
  /** The hyperedge row is overwritten, so past state has to come from the events. */
  async before(taskId: string, root: string, ts: number): Promise<Answer<Snapshot>> {
    const past = this.db.all<{ type: string; amount: number | null }>(
      `SELECT event_type AS type, json_extract(metadata, '$.amount') AS amount FROM call_graph_events WHERE task_id = ? AND created_at < ? ORDER BY created_at`, taskId, ts)
    const mandates = this.db.all<{ id: string }>(
      `${this.#tree} SELECT json_extract(e.metadata, '$.mandateId') AS id FROM call_graph_events e WHERE e.event_type IN ('delegate', 'subdelegate') AND e.created_at < ?
         AND json_extract(e.metadata, '$.mandateId') IN (SELECT id FROM tree)
         AND NOT EXISTS (SELECT 1 FROM call_graph_events r WHERE r.event_type = 'revoke' AND r.created_at < ? AND json_extract(r.metadata, '$.mandateId') = json_extract(e.metadata, '$.mandateId'))`,
      root, ts, ts)
    return {
      basis: 'annotation',
      value: {
        phase: lastPhase(past.map((p) => p.type)),
        held: past.reduce((n, p) => n + (p.type === 'deposit' ? p.amount! : p.type === 'settle' || p.type === 'refund' ? -p.amount! : 0), 0),
        mandates: sorted(mandates.map((m) => m.id)),
      },
    }
  }

  project() {
    return null
  }
  /** The production route handler itself, reading this database through its Cloudflare binding. */
  async callRoute(taskId: string): Promise<{ status: number; body: Record<string, any> }> {
    const globals = globalThis as unknown as Record<symbol, unknown>
    const [context, url] = [globals[CONTEXT], process.env.DATABASE_URL]
    // With DATABASE_URL set the route would read Postgres. It must never do that here.
    delete process.env.DATABASE_URL
    globals[CONTEXT] = { env: { TRUST_STORE: { idFromName: (name: string) => name, get: () => this.#stub } } }
    try {
      const response = await callgraphRoute(new Request('https://benchmark.invalid'), { params: Promise.resolve({ taskId }) })
      return { status: response.status, body: await response.json() }
    } finally {
      if (context === undefined) delete globals[CONTEXT]
      else globals[CONTEXT] = context
      if (url !== undefined) process.env.DATABASE_URL = url
    }
  }

  exportOcel() {
    const rows = this.db.all<Row>('SELECT * FROM call_graph_events ORDER BY created_at, event_hash')
    return toOcel(rows.map((r) => {
      const note = JSON.parse(r.metadata) as Note
      return { id: note.opId, type: r.event_type, ts: r.created_at, attributes: { ifcLabel: r.ifc_label, ...(note.amount === undefined ? {} : { amount: note.amount }) }, relations: relationsOf(note) }
    }))
  }
}

export const isRefusal = (error: unknown) => error instanceof CallGraphError || error instanceof HypergraphInvariantError
