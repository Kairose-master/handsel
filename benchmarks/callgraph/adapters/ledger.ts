/**
 * Candidate C: append-only double-entry ledger. MOCK money only: "uUSDC-mock"
 * is a number in a temporary SQLite file and is connected to nothing.
 *
 * Rules: every entry balances per asset, an escrow account never goes below
 * zero, and an idempotency key names one entry for good. An op that moves no
 * money is an entry with no postings.
 */
import { hashCanonical } from '@/lib/trust/envelope'
import { toOcel } from '../mining'
import { SqlAdapter } from '../sqlite'
import { RuleViolation, type Adapter, type Concept, type Projection, type TamperId } from '../types'
import { activityOf, contentOf, ids, lastPhase, sorted, type Op } from '../workload'
import { swapTimes } from './ocel'

const ASSET = 'uUSDC-mock'
const SCHEMA = `
  CREATE TABLE journal_entry (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, idem_key TEXT NOT NULL UNIQUE, body_hash TEXT NOT NULL,
    task_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, mandate_id TEXT, ts INTEGER NOT NULL);
  CREATE INDEX journal_entry_task ON journal_entry (task_id, ts);
  CREATE INDEX journal_entry_mandate ON journal_entry (mandate_id);
  CREATE TABLE posting (entry_seq INTEGER NOT NULL, line INTEGER NOT NULL, account TEXT NOT NULL, asset TEXT NOT NULL, amount INTEGER NOT NULL,
    PRIMARY KEY (entry_seq, line)) WITHOUT ROWID;
  CREATE INDEX posting_account ON posting (account);`

/** What the entry is about, whatever nonce or op id it arrived with. */
function subjectOf(op: Op): string {
  if (op.kind === 'disclose') return `${op.inputs}>${op.discloseTo}`
  if (op.kind === 'approve') return op.approvalId!
  return op.escrowId ?? op.intentId ?? op.mandateId ?? op.taskId
}

function postingsOf(op: Op): [account: string, amount: number][] {
  if (op.kind === 'deposit') return [[`funding:${op.requester}`, -op.amount!], [`escrow:${op.escrowId}`, op.amount!]]
  if (op.kind === 'settle') return [[`escrow:${op.escrowId}`, -op.amount!], [`paid:${op.payee}`, op.amount!]]
  if (op.kind === 'refund') return [[`escrow:${op.escrowId}`, -op.amount!], [`funding:${op.payee}`, op.amount!]]
  return []
}

type Entry = { seq: number; id: string; task_id: string; kind: string; actor: string; mandate_id: string | null; ts: number }

export class LedgerAdapter extends SqlAdapter implements Adapter {
  readonly id = 'C'
  readonly concepts = new Set<Concept>(['receipt', 'intent', 'payee', 'escrow'])
  constructor(path?: string) {
    super(SCHEMA, path)
  }

  protected bind(op: Op) {
    return () => {
      const { db } = this
      const key = `${op.kind}:${subjectOf(op)}`
      const body = hashCanonical(contentOf(op))
      const earlier = db.get<{ body_hash: string }>('SELECT body_hash FROM journal_entry WHERE idem_key = ?', key)
      if (earlier?.body_hash === body) return 'duplicate' as const
      if (earlier) throw new RuleViolation(`${key} already names a different entry`)
      const { lastInsertRowid } = db.run(
        'INSERT INTO journal_entry (id, idem_key, body_hash, task_id, kind, actor, mandate_id, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        op.id, key, body, op.taskId, activityOf(op), op.actor, op.mandateId ?? null, op.ts,
      )
      const postings = postingsOf(op)
      if (postings.reduce((n, [, amount]) => n + amount, 0) !== 0) throw new RuleViolation('entry does not balance')
      postings.forEach(([account, amount], line) => db.run('INSERT INTO posting VALUES (?, ?, ?, ?, ?)', Number(lastInsertRowid), line, account, ASSET, amount))
      for (const [account] of postings) {
        if (account.startsWith('escrow:') && db.get<{ total: number }>('SELECT sum(amount) AS total FROM posting WHERE account = ?', account)!.total < 0) {
          throw new RuleViolation(`${account} would go below zero`)
        }
      }
      return 'accepted' as const
    }
  }

  async verify() {
    const { db } = this
    const problems = [
      ...db.all<{ id: number }>('SELECT entry_seq AS id FROM posting GROUP BY entry_seq, asset HAVING sum(amount) <> 0').map((r) => `entry ${r.id} does not balance`),
      ...db.all<{ id: number }>('SELECT entry_seq AS id FROM posting WHERE entry_seq NOT IN (SELECT seq FROM journal_entry)').map((r) => `posting without entry ${r.id}`),
      ...db.all<{ id: string }>(`SELECT id FROM journal_entry WHERE kind IN ('deposit', 'settle', 'refund') AND seq NOT IN (SELECT entry_seq FROM posting)`)
        .map((r) => `${r.id} moves no money`),
    ]
    const balance = new Map<string, number>()
    for (const p of db.all<{ account: string; amount: number }>(
      `SELECT p.account, p.amount FROM posting p JOIN journal_entry e ON e.seq = p.entry_seq WHERE p.account LIKE 'escrow:%' ORDER BY e.ts, e.seq`)) {
      const next = (balance.get(p.account) ?? 0) + p.amount
      balance.set(p.account, next)
      if (next < 0) problems.push(`${p.account} below zero`)
    }
    return problems
  }

  tamper(id: TamperId): boolean {
    const { t1, es1 } = ids(0)
    const { db } = this
    const entry = (name: string) => db.get<{ seq: number }>('SELECT seq FROM journal_entry WHERE id = ?', `${t1}/${name}`)!.seq
    const drop = (name: string) => {
      const seq = entry(name)
      db.run('DELETE FROM posting WHERE entry_seq = ?', seq)
      db.run('DELETE FROM journal_entry WHERE seq = ?', seq)
    }
    switch (id) {
      case 'M1a': db.run(`UPDATE journal_entry SET actor = 'mallory' WHERE seq = ?`, entry('deposit')); break
      case 'M1b': db.run('UPDATE posting SET amount = 1100000 WHERE account = ? AND amount = 1000000', `escrow:${es1}`); break
      case 'M2a': this.rewriteEverywhere('orchestrator', 'mallory'); break
      // Both legs of deposit and settlement, so every sum still works out.
      case 'M2b': db.run('UPDATE posting SET amount = sign(amount) * 1100000 WHERE entry_seq IN (?, ?)', entry('deposit'), entry('settle')); break
      case 'M3a': drop('receipt'); break
      case 'M3b': db.run('DELETE FROM posting WHERE entry_seq = ? AND line = 1', entry('deposit')); break
      case 'M4': drop('settle'); break
      case 'M5': swapTimes(db, 'journal_entry', `${t1}/deposit`, `${t1}/settle`); break
      case 'M6a': db.run(`UPDATE posting SET account = 'paid:mallory' WHERE entry_seq = ? AND line = 1`, entry('settle')); break
      case 'M6b': return false
      case 'M7': break
    }
    return true
  }

  async timeline(taskId: string) {
    const rows = this.db.all<{ ts: number; type: string; actor: string }>('SELECT ts, kind AS type, actor FROM journal_entry WHERE task_id = ? ORDER BY ts', taskId)
    return { basis: 'native' as const, value: { timeline: rows.map((r) => ({ ...r })), state: lastPhase(rows.map((r) => r.type)) } }
  }
  /** An entry carries one mandate id. Which mandate that one came from is not recorded. */
  async sharing(root: string) {
    const rows = this.db.all<{ task: string; op: string }>('SELECT task_id AS task, id AS op FROM journal_entry WHERE mandate_id = ?', root)
    return { basis: 'native' as const, value: { tasks: sorted(rows.map((r) => r.task)), events: sorted(rows.map((r) => r.op)) } }
  }
  async totals(root: string) {
    const rows = this.db.all<{ kind: string; total: number }>(
      `SELECT e.kind, sum(-gone.amount) AS total FROM journal_entry d JOIN posting held ON held.entry_seq = d.seq AND held.account LIKE 'escrow:%'
       JOIN posting gone ON gone.account = held.account AND gone.amount < 0 JOIN journal_entry e ON e.seq = gone.entry_seq
       WHERE d.mandate_id = ? AND d.kind = 'deposit' GROUP BY e.kind`, root)
    const of = (kind: string) => rows.find((r) => r.kind === kind)?.total ?? 0
    return { basis: 'native' as const, value: { settled: of('settle'), refunded: of('refund') } }
  }
  async lineage() {
    return null
  }
  async illegalCalls() {
    const rows = this.db.all<{ id: string }>(
      `SELECT c.id FROM journal_entry c WHERE c.kind LIKE 'call:%' AND (c.mandate_id IS NULL
         OR NOT EXISTS (SELECT 1 FROM journal_entry d WHERE d.mandate_id = c.mandate_id AND d.kind IN ('delegate', 'subdelegate') AND d.ts < c.ts)
         OR EXISTS (SELECT 1 FROM journal_entry r WHERE r.mandate_id = c.mandate_id AND r.kind = 'revoke' AND r.ts < c.ts))`)
    return { basis: 'native' as const, value: sorted(rows.map((r) => r.id)) }
  }
  async before(taskId: string, root: string, ts: number) {
    const kinds = this.db.all<{ kind: string }>('SELECT kind FROM journal_entry WHERE task_id = ? AND ts < ? ORDER BY ts', taskId, ts)
    const { held } = this.db.get<{ held: number }>(
      `SELECT coalesce(sum(p.amount), 0) AS held FROM journal_entry e JOIN posting p ON p.entry_seq = e.seq
       WHERE e.task_id = ? AND e.ts < ? AND p.account LIKE 'escrow:%'`, taskId, ts)!
    const mandates = this.db.all<{ id: string }>(
      `SELECT mandate_id AS id FROM journal_entry WHERE mandate_id = ? AND ts < ? GROUP BY mandate_id
       HAVING sum(kind = 'revoke') = 0 AND sum(kind IN ('delegate', 'subdelegate')) > 0`, root, ts)
    return { basis: 'native' as const, value: { phase: lastPhase(kinds.map((k) => k.kind)), held, mandates: mandates.map((m) => m.id) } }
  }

  project(taskId: string): Projection {
    const rows = this.db.all<Entry>('SELECT * FROM journal_entry WHERE task_id = ? ORDER BY ts', taskId)
    const legsOf = (seq: number) =>
      this.db.all<{ account: string; asset: string; amount: number }>('SELECT account, asset, amount FROM posting WHERE entry_seq = ? ORDER BY line', seq).map((p) => ({ ...p }))
    const deposit = rows.find((r) => r.kind === 'deposit')
    const legs = deposit ? legsOf(deposit.seq) : []
    return {
      events: rows.map((r) => ({ opId: r.id, eventType: r.kind, actorId: r.actor, createdAt: r.ts, payload: legsOf(r.seq) })),
      hyperedge: deposit
        ? { requesterId: legs[0].account.slice('funding:'.length), bountyMicroUsdc: legs[1].amount, status: lastPhase(rows.map((r) => r.kind))! }
        : null,
    }
  }
  exportOcel() {
    const legs = new Map<number, { account: string; amount: number }[]>()
    for (const p of this.db.all<{ entry_seq: number; account: string; amount: number }>('SELECT * FROM posting ORDER BY entry_seq, line')) {
      legs.set(p.entry_seq, [...(legs.get(p.entry_seq) ?? []), p])
    }
    return toOcel(this.db.all<Entry>('SELECT * FROM journal_entry ORDER BY ts').map((e) => {
      const relations: [string, string, string][] = [[e.task_id, 'task', 'task'], [e.actor, 'agent', 'actor']]
      if (e.mandate_id) relations.push([e.mandate_id, 'mandate', 'mandate'])
      const postings = legs.get(e.seq) ?? []
      for (const { account } of postings) {
        const [type, id] = account.split(':')
        if (type === 'escrow') relations.push([id, 'escrow', 'escrow'])
        else if (e.kind !== 'deposit') relations.push([id, 'agent', 'payee'])
      }
      return { id: e.id, type: e.kind, ts: e.ts, attributes: postings.length ? { amount: Math.abs(postings[0].amount) } : {}, relations }
    }))
  }
}
