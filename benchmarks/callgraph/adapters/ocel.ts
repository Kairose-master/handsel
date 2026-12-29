/**
 * Candidate A: object-centric event log in the shape of OCEL 2.0, with labels
 * kept in their own versioned table. A log records; its only rules are keys and
 * references, so it refuses nothing else.
 */
import { toOcel } from '../mining'
import { SqlAdapter } from '../sqlite'
import type { Adapter, Concept, Projection, TamperId } from '../types'
import { activityOf, ids, lastPhase, phaseOf, relationsOf, sorted, type Op } from '../workload'

const SCHEMA = `
  CREATE TABLE ocel_event (id TEXT PRIMARY KEY, type TEXT NOT NULL, ts INTEGER NOT NULL, attrs TEXT NOT NULL);
  CREATE TABLE ocel_object (id TEXT PRIMARY KEY, type TEXT NOT NULL);
  CREATE TABLE ocel_e2o (event_id TEXT NOT NULL, object_id TEXT NOT NULL, qualifier TEXT NOT NULL, PRIMARY KEY (event_id, object_id, qualifier)) WITHOUT ROWID;
  CREATE INDEX ocel_e2o_object ON ocel_e2o (object_id, qualifier);
  CREATE TABLE ocel_change (object_id TEXT NOT NULL, name TEXT NOT NULL, ts INTEGER NOT NULL, event_id TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (object_id, name, ts, event_id)) WITHOUT ROWID;
  CREATE INDEX ocel_change_value ON ocel_change (name, value);
  CREATE TABLE object_label (object_id TEXT NOT NULL, version INTEGER NOT NULL, ifc TEXT NOT NULL, readers TEXT, event_id TEXT NOT NULL,
    PRIMARY KEY (object_id, version)) WITHOUT ROWID;
  CREATE INDEX object_label_event ON object_label (event_id);`

/** A mandate and everything delegated from it. CROSS JOIN fixes SQLite's join order, which otherwise starts from the largest table. */
const TREE = `WITH RECURSIVE tree(id) AS (SELECT ? UNION SELECT c.object_id FROM tree CROSS JOIN ocel_change c ON c.name = 'parent' AND c.value = tree.id)`

export class OcelAdapter extends SqlAdapter implements Adapter {
  readonly id = 'A'
  readonly concepts = new Set<Concept>(['approval', 'delegation', 'receipt', 'intent', 'readers', 'payee', 'escrow'])
  constructor(path?: string) {
    super(SCHEMA, path)
  }

  protected bind(op: Op) {
    return () => {
      const { db } = this
      const added = db.run('INSERT OR IGNORE INTO ocel_event VALUES (?, ?, ?, ?)', op.id, activityOf(op), op.ts, JSON.stringify(attributesOf(op)))
      if (Number(added.changes) === 0) return 'duplicate' as const
      for (const [id, type, qualifier] of relationsOf(op)) {
        db.run('INSERT OR IGNORE INTO ocel_object VALUES (?, ?)', id, type)
        db.run('INSERT INTO ocel_e2o VALUES (?, ?, ?)', op.id, id, qualifier)
      }
      for (const [object, name, value] of changesOf(op)) db.run('INSERT INTO ocel_change VALUES (?, ?, ?, ?, ?)', object, name, op.ts, op.id, value)
      if (op.output) {
        db.run(
          'INSERT INTO object_label SELECT ?, coalesce(max(version), 0) + 1, ?, ?, ? FROM object_label WHERE object_id = ?',
          op.output, op.label, op.readers ? JSON.stringify(op.readers) : null, op.id, op.output,
        )
      }
      return 'accepted' as const
    }
  }

  async verify() {
    const check = (problem: string, sql: string) => this.db.all<{ id: string }>(sql).map((r) => `${problem}: ${r.id}`)
    return [
      ...check('relation to a missing event', 'SELECT event_id AS id FROM ocel_e2o WHERE event_id NOT IN (SELECT id FROM ocel_event)'),
      ...check('relation to a missing object', 'SELECT object_id AS id FROM ocel_e2o WHERE object_id NOT IN (SELECT id FROM ocel_object)'),
      ...check('event without a task', `SELECT id FROM ocel_event e WHERE NOT EXISTS (SELECT 1 FROM ocel_e2o r WHERE r.event_id = e.id AND r.qualifier = 'task')`),
      ...check('object no event mentions', 'SELECT id FROM ocel_object o WHERE NOT EXISTS (SELECT 1 FROM ocel_e2o r WHERE r.object_id = o.id)'),
      ...check('change by a missing event', 'SELECT event_id AS id FROM ocel_change WHERE event_id NOT IN (SELECT id FROM ocel_event)'),
      ...check('label by a missing event', 'SELECT event_id AS id FROM object_label WHERE event_id NOT IN (SELECT id FROM ocel_event)'),
      ...check('data without a label', `SELECT id FROM ocel_object WHERE type = 'data' AND id NOT IN (SELECT object_id FROM object_label)`),
      ...check('gap in label versions', 'SELECT object_id AS id FROM object_label GROUP BY object_id HAVING max(version) <> count(*)'),
    ]
  }

  tamper(id: TamperId): boolean {
    const { t1, es1, es2, final } = ids(0)
    const { db } = this
    const drop = (event: string) => {
      db.run('DELETE FROM ocel_event WHERE id = ?', event)
      for (const table of ['ocel_e2o', 'ocel_change', 'object_label']) db.run(`DELETE FROM ${table} WHERE event_id = ?`, event)
    }
    switch (id) {
      case 'M1a':
        db.run(`INSERT INTO ocel_object VALUES ('mallory', 'agent')`)
        db.run(`UPDATE ocel_e2o SET object_id = 'mallory' WHERE event_id = ? AND qualifier = 'actor'`, `${t1}/deposit`)
        break
      case 'M1b': db.run(`UPDATE ocel_event SET attrs = json_set(attrs, '$.amount', 1100000) WHERE id = ?`, `${t1}/deposit`); break
      case 'M2a': case 'M2b': return false
      case 'M3a': drop(`${t1}/receipt`); break
      case 'M3b': db.run(`DELETE FROM ocel_e2o WHERE event_id = ? AND qualifier = 'input'`, `${t1}/receipt`); break
      case 'M4': drop(`${t1}/settle`); break
      case 'M5': swapTimes(db, 'ocel_event', `${t1}/deposit`, `${t1}/settle`); break
      case 'M6a': db.run('UPDATE ocel_e2o SET object_id = ? WHERE event_id = ? AND object_id = ?', es2, `${t1}/settle`, es1); break
      case 'M6b': db.run(`UPDATE object_label SET ifc = 'trusted_system' WHERE object_id = ?`, final); break
      case 'M7': break
    }
    return true
  }

  async timeline(taskId: string) {
    const rows = this.db.all<{ ts: number; type: string; actor: string }>(
      `SELECT e.ts, e.type, a.object_id AS actor FROM ocel_e2o t JOIN ocel_event e ON e.id = t.event_id
       JOIN ocel_e2o a ON a.event_id = e.id AND a.qualifier = 'actor' WHERE t.object_id = ? AND t.qualifier = 'task' ORDER BY e.ts`, taskId)
    const phase = this.db.get<{ value: string }>(`SELECT value FROM ocel_change WHERE object_id = ? AND name = 'phase' ORDER BY ts DESC LIMIT 1`, taskId)
    return { basis: 'native' as const, value: { timeline: rows.map((r) => ({ ...r })), state: phase?.value ?? null } }
  }
  async sharing(root: string) {
    const rows = this.db.all<{ task: string; op: string }>(
      `${TREE} SELECT m.event_id AS op, t.object_id AS task FROM tree CROSS JOIN ocel_e2o m ON m.object_id = tree.id AND m.qualifier = 'mandate'
       CROSS JOIN ocel_e2o t ON t.event_id = m.event_id AND t.qualifier = 'task'`, root)
    return { basis: 'native' as const, value: { tasks: sorted(rows.map((r) => r.task)), events: sorted(rows.map((r) => r.op)) } }
  }
  async totals(root: string) {
    const rows = this.db.all<{ type: string; total: number }>(
      `${TREE} SELECT e.type, sum(json_extract(e.attrs, '$.amount')) AS total FROM tree
       CROSS JOIN ocel_e2o m ON m.object_id = tree.id AND m.qualifier = 'mandate' CROSS JOIN ocel_e2o d ON d.event_id = m.event_id AND d.qualifier = 'escrow'
       CROSS JOIN ocel_e2o p ON p.object_id = d.object_id AND p.qualifier = 'escrow' CROSS JOIN ocel_event e ON e.id = p.event_id AND e.type IN ('settle', 'refund')
       GROUP BY e.type`, root)
    const of = (type: string) => rows.find((r) => r.type === type)?.total ?? 0
    return { basis: 'native' as const, value: { settled: of('settle'), refunded: of('refund') } }
  }
  async lineage(dataId: string) {
    const rows = this.db.all<{ id: string }>(
      `WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT i.object_id FROM up JOIN ocel_e2o o ON o.object_id = up.id AND o.qualifier = 'output'
         JOIN ocel_e2o i ON i.event_id = o.event_id AND i.qualifier = 'input') SELECT id FROM up`, dataId)
    return { basis: 'native' as const, value: sorted(rows.map((r) => r.id)) }
  }
  async illegalCalls() {
    const calls = this.db.all<{ id: string; ts: number; mandate: string | null }>(
      `SELECT e.id, e.ts, m.object_id AS mandate FROM ocel_event e LEFT JOIN ocel_e2o m ON m.event_id = e.id AND m.qualifier = 'mandate' WHERE e.type LIKE 'call:%'`)
    const changes = this.db.all<{ id: string; name: string; value: string; ts: number }>(
      `SELECT object_id AS id, name, value, ts FROM ocel_change WHERE name IN ('parent', 'mandateStatus')`)
    const parent = new Map(changes.filter((c) => c.name === 'parent').map((c) => [c.id, c.value]))
    const from = new Map(changes.filter((c) => c.value === 'live').map((c) => [c.id, c.ts]))
    const until = new Map(changes.filter((c) => c.value === 'revoked').map((c) => [c.id, c.ts]))
    const legal = (mandate: string | null, ts: number) => {
      if (!mandate) return false
      for (let m: string | undefined = mandate; m; m = parent.get(m)) {
        if (!((from.get(m) ?? Infinity) < ts && ts < (until.get(m) ?? Infinity))) return false
      }
      return true
    }
    return { basis: 'native' as const, value: sorted(calls.filter((c) => !legal(c.mandate, c.ts)).map((c) => c.id)) }
  }
  async before(taskId: string, root: string, ts: number) {
    const at = (object: string, name: string) =>
      this.db.get<{ value: string }>('SELECT value FROM ocel_change WHERE object_id = ? AND name = ? AND ts < ? ORDER BY ts DESC LIMIT 1', object, name, ts)?.value ?? null
    const escrows = this.db.all<{ id: string }>(
      `SELECT DISTINCT x.object_id AS id FROM ocel_e2o t JOIN ocel_e2o x ON x.event_id = t.event_id AND x.qualifier = 'escrow'
       WHERE t.object_id = ? AND t.qualifier = 'task'`, taskId)
    const mandates = this.db.all<{ id: string }>(`${TREE} SELECT id FROM tree`, root).map((r) => r.id)
    return {
      basis: 'native' as const,
      value: {
        phase: at(taskId, 'phase'),
        held: escrows.reduce((n, e) => n + Number(at(e.id, 'held') ?? 0), 0),
        mandates: sorted(mandates.filter((m) => at(m, 'mandateStatus') === 'live')),
      },
    }
  }

  project(taskId: string): Projection {
    const rows = this.db.all<{ id: string; type: string; ts: number; attrs: string }>(
      `SELECT e.* FROM ocel_e2o t JOIN ocel_event e ON e.id = t.event_id WHERE t.object_id = ? AND t.qualifier = 'task' ORDER BY e.ts`, taskId)
    const related = (event: string, qualifier: string) =>
      this.db.get<{ id: string }>('SELECT object_id AS id FROM ocel_e2o WHERE event_id = ? AND qualifier = ?', event, qualifier)?.id
    const deposit = rows.find((r) => r.type === 'deposit')
    const terms = deposit && (JSON.parse(deposit.attrs) as ReturnType<typeof attributesOf>)
    return {
      events: rows.map((r) => {
        const label = this.db.get<{ ifc: Op['label'] }>('SELECT ifc FROM object_label WHERE event_id = ?', r.id)?.ifc
        const relations = this.db.all<object>('SELECT object_id, qualifier FROM ocel_e2o WHERE event_id = ?', r.id).map((x) => ({ ...x }))
        return {
          opId: r.id, eventType: r.type, actorId: related(r.id, 'actor')!, createdAt: r.ts, receiptId: related(r.id, 'receipt') ?? null,
          payload: { attrs: JSON.parse(r.attrs), relations },
          // Labels belong to data objects, so an event that produced none has no label.
          ...(label ? { ifcLabel: label } : {}),
        }
      }),
      hyperedge: terms
        ? {
            requesterId: terms.requester, workerId: related(deposit.id, 'payee'), evaluatorId: terms.evaluator, bountyMicroUsdc: terms.amount,
            status: lastPhase(rows.map((r) => r.type))!,
          }
        : null,
    }
  }
  exportOcel() {
    const relations = new Map<string, [string, string, string][]>()
    for (const r of this.db.all<{ e: string; o: string; type: string; q: string }>(
      'SELECT r.event_id AS e, r.object_id AS o, x.type, r.qualifier AS q FROM ocel_e2o r JOIN ocel_object x ON x.id = r.object_id')) {
      const list = relations.get(r.e)
      if (list) list.push([r.o, r.type, r.q])
      else relations.set(r.e, [[r.o, r.type, r.q]])
    }
    return toOcel(
      this.db.all<{ id: string; type: string; ts: number; attrs: string }>('SELECT * FROM ocel_event ORDER BY ts')
        .map((e) => ({ id: e.id, type: e.type, ts: e.ts, attributes: JSON.parse(e.attrs), relations: relations.get(e.id) ?? [] })),
      this.db.all<{ objectId: string; name: string; ts: number; value: string }>('SELECT object_id AS objectId, name, ts, value FROM ocel_change'),
    )
  }
}

/** Exchange the `ts` of two rows. */
export function swapTimes(db: SqlAdapter['db'], table: string, a: string, b: string) {
  const { total } = db.get<{ total: number }>(`SELECT sum(ts) AS total FROM ${table} WHERE id IN (?, ?)`, a, b)!
  db.run(`UPDATE ${table} SET ts = ? - ts WHERE id IN (?, ?)`, total, a, b)
}

function attributesOf(op: Op) {
  const { amount, nonce, passed, tools, maxMicro, requester, evaluator, payeeSource } = op
  return { amount, nonce, passed, tools: tools?.join(' '), maxMicro, requester, evaluator, payeeSource }
}
function changesOf(op: Op): [object: string, name: string, value: string][] {
  const out: [string, string, string][] = []
  const phase = phaseOf(activityOf(op))
  if (phase) out.push([op.taskId, 'phase', phase])
  if (op.kind === 'delegate') {
    out.push([op.mandateId!, 'mandateStatus', 'live'])
    if (op.parentMandateId) out.push([op.mandateId!, 'parent', op.parentMandateId])
  }
  if (op.kind === 'revoke') out.push([op.mandateId!, 'mandateStatus', 'revoked'])
  if (op.kind === 'deposit') out.push([op.escrowId!, 'held', String(op.amount)])
  if (op.kind === 'settle' || op.kind === 'refund') out.push([op.escrowId!, 'held', '0'])
  return out
}
