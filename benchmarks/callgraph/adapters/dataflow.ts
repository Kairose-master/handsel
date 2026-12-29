/**
 * Candidate D: dataflow graph with reader and writer sets, plus delegated
 * capabilities. Derived data can be read by those who could read ALL of its
 * inputs, and was influenced by EVERYONE who influenced any of them.
 *
 * It has no escrow, no intent and no receipt of its own: amounts are kept in
 * `note`, which no rule reads.
 */
import { toOcel } from '../mining'
import { SqlAdapter } from '../sqlite'
import { RuleViolation, type Adapter, type Concept, type Projection, type TamperId } from '../types'
import { activityOf, ids, lastPhase, sorted, type Op } from '../workload'
import { swapTimes } from './ocel'

const SCHEMA = `
  CREATE TABLE action (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, ts INTEGER NOT NULL, capability_id TEXT, note TEXT);
  CREATE INDEX action_task ON action (task_id, ts);
  CREATE INDEX action_capability ON action (capability_id);
  CREATE TABLE action_input (action_id TEXT NOT NULL, value_id TEXT NOT NULL, PRIMARY KEY (action_id, value_id)) WITHOUT ROWID;
  CREATE TABLE data_value (id TEXT PRIMARY KEY, action_id TEXT NOT NULL, producer TEXT NOT NULL, readers TEXT NOT NULL, writers TEXT NOT NULL);
  CREATE TABLE derivation (child TEXT NOT NULL, parent TEXT NOT NULL, PRIMARY KEY (child, parent)) WITHOUT ROWID;
  CREATE TABLE capability (id TEXT PRIMARY KEY, parent_id TEXT, holder TEXT NOT NULL, tools TEXT NOT NULL, max_micro INTEGER NOT NULL, action_id TEXT NOT NULL);
  CREATE INDEX capability_parent ON capability (parent_id);
  CREATE TABLE revocation (capability_id TEXT PRIMARY KEY, action_id TEXT NOT NULL, ts INTEGER NOT NULL);
  CREATE TABLE approval (id TEXT PRIMARY KEY, grantee TEXT NOT NULL, action_id TEXT NOT NULL);
  CREATE TABLE approval_use (approval_id TEXT PRIMARY KEY, action_id TEXT NOT NULL);
  CREATE INDEX approval_use_action ON approval_use (action_id);`

type Capability = { id: string; parent_id: string | null; holder: string; tools: string; max_micro: number; action_id: string }
type DataValue = { id: string; action_id: string; producer: string; readers: string; writers: string }
type ActionRow = { id: string; task_id: string; kind: string; actor: string; ts: number; capability_id: string | null; note: string | null }

const list = (json: string) => JSON.parse(json) as string[]
/** CROSS JOIN fixes SQLite's join order, which otherwise starts from the largest table. */
const TREE = 'WITH RECURSIVE tree(id) AS (SELECT ? UNION SELECT c.id FROM tree CROSS JOIN capability c ON c.parent_id = tree.id)'

const readersOf = (inputs: DataValue[]) => sorted(list(inputs[0].readers).filter((r) => inputs.every((v) => list(v.readers).includes(r))))
const writersOf = (inputs: DataValue[], producer: string) => sorted([producer, ...inputs.flatMap((v) => list(v.writers))])
const isWider = (child: { tools: string[]; max: number }, parent: Capability) =>
  child.max > parent.max_micro || child.tools.some((t) => !list(parent.tools).includes(t))

export class DataflowAdapter extends SqlAdapter implements Adapter {
  readonly id = 'D'
  readonly concepts = new Set<Concept>(['approval', 'delegation', 'readers', 'payee'])
  constructor(path?: string) {
    super(SCHEMA, path)
  }

  #value(id: string): DataValue {
    const value = this.db.get<DataValue>('SELECT * FROM data_value WHERE id = ?', id)
    if (!value) throw new RuleViolation(`no value ${id}`)
    return value
  }
  /** The capability, then its ancestors, all present and none revoked. */
  #chain(id: string | null | undefined): Capability[] {
    const chain: Capability[] = []
    for (let next = id ?? null; next; next = chain[chain.length - 1].parent_id) {
      const found = this.db.get<Capability>('SELECT * FROM capability WHERE id = ?', next)
      if (!found) throw new RuleViolation(`no capability ${next}`)
      if (this.db.get('SELECT 1 FROM revocation WHERE capability_id = ?', next)) throw new RuleViolation(`capability ${next} is revoked`)
      chain.push(found)
    }
    if (chain.length === 0) throw new RuleViolation('no capability')
    return chain
  }
  #assertApproved(approvalId: string | undefined, grantee: string) {
    const approval = approvalId && this.db.get<{ grantee: string }>('SELECT grantee FROM approval WHERE id = ?', approvalId)
    if (!approval || approval.grantee !== grantee) throw new RuleViolation(`no approval for ${grantee}`)
  }

  protected bind(op: Op) {
    const inputs = (op.inputs ?? []).map((id) => this.#value(id))
    const reader = op.discloseTo ?? op.callee ?? op.actor
    let approval: string | undefined
    const secret = inputs.find((v) => !list(v.readers).includes(reader))
    if (secret) {
      // The one way past a reader set is an approval naming the new reader, used once.
      if (op.kind !== 'disclose') throw new RuleViolation(`${reader} may not read ${secret.id}`)
      this.#assertApproved(op.approvalId, reader)
      approval = op.approvalId
    }
    if (op.kind === 'delegate' && op.parentMandateId) {
      const [parent] = this.#chain(op.parentMandateId)
      if (parent.holder !== op.actor) throw new RuleViolation('only the holder may delegate')
      if (isWider({ tools: op.tools!, max: op.maxMicro! }, parent)) throw new RuleViolation('child capability is wider than its parent')
    } else if (op.kind === 'delegate') {
      this.#assertApproved(op.approvalId, op.delegate!)
      approval = op.approvalId
    }
    if (op.kind === 'deposit' || op.kind === 'call') {
      const [capability] = this.#chain(op.mandateId)
      if (capability.holder !== op.actor) throw new RuleViolation('capability belongs to someone else')
      if (op.kind === 'call' && !list(capability.tools).includes(op.tool!)) throw new RuleViolation(`${op.tool} is outside the capability`)
      if (op.kind === 'deposit' && op.amount! > capability.max_micro) throw new RuleViolation('amount is above the capability')
    }
    if (op.kind === 'settle') {
      // Nobody but the requester may have influenced who gets paid.
      const requester = this.db.get<{ actor: string }>(`SELECT actor FROM action WHERE task_id = ? AND kind = 'request'`, op.taskId)?.actor
      if (!op.payeeSource || list(this.#value(op.payeeSource).writers).some((w) => w !== requester)) throw new RuleViolation('payee comes from untrusted data')
    }

    return () => {
      const { db } = this
      const note = JSON.stringify({ amount: op.amount, payee: op.payee, escrowId: op.escrowId })
      db.run('INSERT INTO action VALUES (?, ?, ?, ?, ?, ?, ?)', op.id, op.taskId, activityOf(op), op.actor, op.ts, op.mandateId ?? null, note === '{}' ? null : note)
      for (const id of new Set([...(op.inputs ?? []), ...(op.payeeSource ? [op.payeeSource] : [])])) db.run('INSERT INTO action_input VALUES (?, ?)', op.id, id)
      if (op.output) {
        const readers = inputs.length ? readersOf(inputs) : sorted(op.readers ?? [op.actor])
        db.run('INSERT INTO data_value VALUES (?, ?, ?, ?, ?)', op.output, op.id, op.actor, JSON.stringify(readers), JSON.stringify(writersOf(inputs, op.actor)))
        for (const v of inputs) db.run('INSERT INTO derivation VALUES (?, ?)', op.output, v.id)
      }
      if (op.kind === 'approve') db.run('INSERT INTO approval VALUES (?, ?, ?)', op.approvalId!, op.delegate!, op.id)
      // The primary key is what makes an approval single-use when two requests race.
      if (approval) db.run('INSERT INTO approval_use VALUES (?, ?)', approval, op.id)
      if (op.kind === 'delegate') {
        db.run('INSERT INTO capability VALUES (?, ?, ?, ?, ?, ?)', op.mandateId!, op.parentMandateId ?? null, op.delegate!, JSON.stringify(op.tools), op.maxMicro!, op.id)
      }
      if (op.kind === 'revoke') db.run('INSERT INTO revocation VALUES (?, ?, ?)', op.mandateId!, op.id, op.ts)
      return 'accepted' as const
    }
  }

  async verify() {
    const { db } = this
    const problems: string[] = []
    const actions = new Map(db.all<ActionRow>('SELECT * FROM action').map((a) => [a.id, a]))
    const values = new Map(db.all<DataValue>('SELECT * FROM data_value').map((v) => [v.id, v]))
    const capabilities = new Map(db.all<Capability>('SELECT * FROM capability').map((c) => [c.id, c]))
    const revoked = new Map(db.all<{ capability_id: string; ts: number }>('SELECT * FROM revocation').map((r) => [r.capability_id, r.ts]))
    const parents = new Map<string, string[]>()
    for (const d of db.all<{ child: string; parent: string }>('SELECT * FROM derivation')) {
      if (!values.has(d.child) || !values.has(d.parent)) problems.push(`derivation ${d.child} < ${d.parent} is dangling`)
      parents.set(d.child, [...(parents.get(d.child) ?? []), d.parent])
    }
    for (const v of values.values()) {
      const action = actions.get(v.action_id)
      if (!action) problems.push(`${v.id} was produced by a missing action`)
      else if (action.actor !== v.producer) problems.push(`${v.id} names another producer`)
      const from = (parents.get(v.id) ?? []).flatMap((p) => values.get(p) ?? [])
      if (from.length && JSON.stringify(readersOf(from)) !== v.readers) problems.push(`${v.id}: readers do not follow from its inputs`)
      if (JSON.stringify(writersOf(from, v.producer)) !== v.writers) problems.push(`${v.id}: writers do not follow from its inputs`)
    }
    for (const i of db.all<{ action_id: string; value_id: string }>('SELECT * FROM action_input')) {
      const made = actions.get(values.get(i.value_id)?.action_id ?? '')
      const used = actions.get(i.action_id)
      if (!made || !used) problems.push(`${i.action_id} uses ${i.value_id}, which is missing`)
      else if (made.ts >= used.ts) problems.push(`${i.action_id} uses ${i.value_id} before it existed`)
    }
    for (const c of capabilities.values()) {
      const parent = c.parent_id ? capabilities.get(c.parent_id) : undefined
      if (c.parent_id && !parent) problems.push(`${c.id} has no parent`)
      if (parent && isWider({ tools: list(c.tools), max: c.max_micro }, parent)) problems.push(`${c.id} is wider than its parent`)
    }
    for (const a of actions.values()) {
      if (a.kind !== 'deposit' && !a.kind.startsWith('call:')) continue
      if (capabilities.get(a.capability_id ?? '')?.holder !== a.actor) problems.push(`${a.id}: actor does not hold the capability`)
      for (let c = capabilities.get(a.capability_id ?? ''); c; c = capabilities.get(c.parent_id ?? '')) {
        if ((actions.get(c.action_id)?.ts ?? Infinity) >= a.ts || (revoked.get(c.id) ?? Infinity) <= a.ts) problems.push(`${a.id}: capability ${c.id} was not live`)
      }
    }
    return problems
  }

  tamper(id: TamperId): boolean {
    const { t1, final, found, input2 } = ids(0)
    const { db } = this
    const drop = (action: string) => {
      db.run('DELETE FROM derivation WHERE child IN (SELECT id FROM data_value WHERE action_id = ?)', action)
      db.run('DELETE FROM data_value WHERE action_id = ?', action)
      db.run('DELETE FROM action_input WHERE action_id = ?', action)
      db.run('DELETE FROM action WHERE id = ?', action)
    }
    switch (id) {
      case 'M1a': db.run(`UPDATE action SET actor = 'mallory' WHERE id = ?`, `${t1}/deposit`); break
      case 'M1b': db.run(`UPDATE action SET note = json_set(note, '$.amount', 1100000) WHERE id = ?`, `${t1}/deposit`); break
      case 'M2a':
        this.rewriteEverywhere('orchestrator', 'mallory')
        // Reader and writer sets are stored sorted, so they have to be sorted again.
        for (const v of db.all<DataValue>('SELECT * FROM data_value')) {
          db.run('UPDATE data_value SET readers = ?, writers = ? WHERE id = ?', JSON.stringify(sorted(list(v.readers))), JSON.stringify(sorted(list(v.writers))), v.id)
        }
        break
      case 'M2b': return false
      case 'M3a': drop(`${t1}/receipt`); break
      case 'M3b': db.run('DELETE FROM derivation WHERE child = ? AND parent = ?', final, found); break
      case 'M4': drop(`${t1}/settle`); break
      case 'M5': swapTimes(db, 'action', `${t1}/deposit`, `${t1}/settle`); break
      case 'M6a': db.run('UPDATE derivation SET parent = ? WHERE child = ? AND parent = ?', input2, final, found); break
      case 'M6b': db.run(`UPDATE data_value SET readers = json_insert(readers, '$[#]', 'agent-z') WHERE id = ?`, final); break
      case 'M7': break
    }
    return true
  }

  async timeline(taskId: string) {
    const rows = this.db.all<{ ts: number; type: string; actor: string }>('SELECT ts, kind AS type, actor FROM action WHERE task_id = ? ORDER BY ts', taskId)
    return { basis: 'native' as const, value: { timeline: rows.map((r) => ({ ...r })), state: lastPhase(rows.map((r) => r.type)) } }
  }
  async sharing(root: string) {
    const rows = this.db.all<{ task: string; op: string }>(`${TREE} SELECT a.task_id AS task, a.id AS op FROM tree CROSS JOIN action a ON a.capability_id = tree.id`, root)
    return { basis: 'native' as const, value: { tasks: sorted(rows.map((r) => r.task)), events: sorted(rows.map((r) => r.op)) } }
  }
  async totals(root: string) {
    const rows = this.db.all<{ kind: string; total: number }>(
      `${TREE} SELECT p.kind, sum(json_extract(p.note, '$.amount')) AS total FROM tree CROSS JOIN action d ON d.capability_id = tree.id AND d.kind = 'deposit'
       CROSS JOIN action p ON p.task_id = d.task_id AND p.kind IN ('settle', 'refund') GROUP BY p.kind`, root)
    const of = (kind: string) => rows.find((r) => r.kind === kind)?.total ?? 0
    return { basis: 'annotation' as const, value: { settled: of('settle'), refunded: of('refund') } }
  }
  async lineage(dataId: string) {
    const rows = this.db.all<{ id: string }>(
      'WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT d.parent FROM up CROSS JOIN derivation d ON d.child = up.id) SELECT id FROM up', dataId)
    return { basis: 'native' as const, value: sorted(rows.map((r) => r.id)) }
  }
  async illegalCalls() {
    const rows = this.db.all<{ id: string }>(
      `WITH RECURSIVE up(call_id, ts, cap) AS (
         SELECT id, ts, capability_id FROM action WHERE kind LIKE 'call:%'
         UNION SELECT up.call_id, up.ts, c.parent_id FROM up JOIN capability c ON c.id = up.cap WHERE c.parent_id IS NOT NULL)
       SELECT DISTINCT up.call_id AS id FROM up LEFT JOIN capability c ON c.id = up.cap LEFT JOIN revocation r ON r.capability_id = up.cap
       WHERE c.id IS NULL OR r.ts < up.ts OR (c.parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM approval_use u WHERE u.action_id = c.action_id))`)
    return { basis: 'native' as const, value: sorted(rows.map((r) => r.id)) }
  }
  async before(taskId: string, root: string, ts: number) {
    const kinds = this.db.all<{ kind: string }>('SELECT kind FROM action WHERE task_id = ? AND ts < ? ORDER BY ts', taskId, ts)
    const live = this.db.all<{ id: string }>(
      `${TREE} SELECT c.id FROM tree CROSS JOIN capability c ON c.id = tree.id CROSS JOIN action a ON a.id = c.action_id AND a.ts < ?
       LEFT JOIN revocation r ON r.capability_id = c.id AND r.ts < ? WHERE r.capability_id IS NULL`, root, ts, ts)
    return { basis: 'native' as const, value: { phase: lastPhase(kinds.map((k) => k.kind)), held: null, mandates: sorted(live.map((r) => r.id)) } }
  }

  project(taskId: string): Projection {
    const rows = this.db.all<ActionRow>('SELECT * FROM action WHERE task_id = ? ORDER BY ts', taskId)
    return {
      events: rows.map((r) => {
        const inputs = this.db.all<{ id: string }>('SELECT value_id AS id FROM action_input WHERE action_id = ?', r.id).map((i) => i.id)
        const sources = inputs.flatMap((id) =>
          this.db.get<{ id: string }>('SELECT a.id FROM data_value v JOIN action a ON a.id = v.action_id WHERE v.id = ? AND a.task_id = ?', id, taskId)?.id ?? [])
        // A reader or writer set is not one of the three trust labels, so ifcLabel stays absent.
        return {
          opId: r.id, eventType: r.kind, actorId: r.actor, createdAt: r.ts, payload: { capability: r.capability_id, inputs, note: r.note },
          ...(sources.length ? { parentIds: sorted(sources) } : {}),
        }
      }),
      hyperedge: null,
    }
  }
  exportOcel() {
    const byAction = <T extends { action_id: string }>(sql: string) => new Map(this.db.all<T>(sql).map((r) => [r.action_id, r]))
    const inputs = new Map<string, string[]>()
    for (const i of this.db.all<{ action_id: string; value_id: string }>('SELECT * FROM action_input')) inputs.set(i.action_id, [...(inputs.get(i.action_id) ?? []), i.value_id])
    const outputs = byAction<DataValue>('SELECT * FROM data_value')
    const capabilities = byAction<Capability>('SELECT * FROM capability')
    const approvals = byAction<{ id: string; grantee: string; action_id: string }>('SELECT * FROM approval')
    const uses = byAction<{ approval_id: string; action_id: string }>('SELECT * FROM approval_use')
    return toOcel(this.db.all<ActionRow>('SELECT * FROM action ORDER BY ts').map((a) => {
      const relations: [string, string, string][] = [[a.task_id, 'task', 'task'], [a.actor, 'agent', 'actor']]
      const add = (id: string | null | undefined, type: string, qualifier: string) => void (id && relations.push([id, type, qualifier]))
      const [capability, approval] = [capabilities.get(a.id), approvals.get(a.id)]
      add(a.capability_id, 'mandate', 'mandate')
      add(capability?.parent_id, 'mandate', 'parent')
      add(capability?.holder ?? approval?.grantee, 'agent', 'delegate')
      add(approval?.id ?? uses.get(a.id)?.approval_id, 'approval', 'approval')
      for (const id of inputs.get(a.id) ?? []) add(id, 'data', 'input')
      add(outputs.get(a.id)?.id, 'data', 'output')
      const note = a.note ? (JSON.parse(a.note) as { amount?: number; payee?: string; escrowId?: string }) : {}
      add(note.escrowId, 'escrow', 'escrow')
      add(note.payee, 'agent', 'payee')
      return { id: a.id, type: a.kind, ts: a.ts, attributes: note.amount === undefined ? {} : { amount: note.amount }, relations }
    }))
  }
}
