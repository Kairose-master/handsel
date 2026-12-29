/**
 * Candidate B: coloured Petri net whose per-call places form a session-type
 * state machine: open -> done, or open -> UNKNOWN -> done.
 *
 * Only firings, tokens and arcs are stored, all append-only. A token is live
 * while no arc consumes it, and a unique index lets one arc do so. A (place,
 * key) pair is used once ever, which is what makes an intent id single-use.
 */
import { toOcel } from '../mining'
import { SqlAdapter } from '../sqlite'
import { RuleViolation, type Adapter, type Concept, type Projection, type TamperId } from '../types'
import { activityOf, ids, lastPhase, sorted, type Op } from '../workload'
import { swapTimes } from './ocel'

const SCHEMA = `
  CREATE TABLE token (id INTEGER PRIMARY KEY, place TEXT NOT NULL, key TEXT NOT NULL, ref TEXT NOT NULL, task_id TEXT NOT NULL, color TEXT NOT NULL,
    UNIQUE (place, key));
  CREATE INDEX token_ref ON token (place, ref);
  CREATE INDEX token_task ON token (task_id, place);
  CREATE TABLE firing (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, transition TEXT NOT NULL, task_id TEXT NOT NULL, actor TEXT NOT NULL, ts INTEGER NOT NULL);
  CREATE INDEX firing_task ON firing (task_id, ts);
  CREATE TABLE arc (firing_seq INTEGER NOT NULL, token_id INTEGER NOT NULL, dir TEXT NOT NULL, PRIMARY KEY (firing_seq, token_id)) WITHOUT ROWID;
  CREATE INDEX arc_token ON arc (token_id, dir);
  CREATE UNIQUE INDEX arc_consume ON arc (token_id) WHERE dir = 'in';
  CREATE UNIQUE INDEX arc_produce ON arc (token_id) WHERE dir = 'out';`

type Color = Record<string, any>
type Token = { place: string; ref: string; color: Color; id?: number; key?: string }
type Parts = { in: Token[]; test: Token[]; out: Token[] }
type Firing = { seq: number; id: string; transition: string; task_id: string; actor: string; ts: number }

/** The places each transition consumes, reads and produces. */
const SHAPES: Record<string, [consume: string[], read: string[], produce: string[]][]> = {
  request: [[[], [], ['task']]],
  approve: [[[], ['task'], ['approval']]],
  delegate: [[['approval'], [], ['mandate', 'budget']]],
  subdelegate: [[['budget'], ['mandate'], ['mandate', 'budget', 'budget']]],
  deposit: [[['budget'], ['task', 'mandate'], ['budget', 'escrow']]],
  call: [[[], ['task', 'mandate'], ['call_open']]],
  return: [[['call_open'], [], ['call_done']]],
  unknown: [[['call_open'], [], ['call_unknown']]],
  receipt: [[['call_open'], [], ['call_done']], [['call_unknown'], [], ['call_done']]],
  verdict: [[[], ['escrow', 'call_done'], ['verdict']]],
  settle: [[['escrow', 'verdict'], [], ['paid']]],
  refund: [[['escrow'], [], ['refunded']]],
  revoke: [[['mandate'], [], ['revoked']]],
}
const kindOf = (transition: string) => transition.split(':')[0]
const places = (tokens: Token[]) => tokens.map((t) => t.place)
const sameBag = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
const money = (tokens: Token[]) => tokens.filter((t) => t.place === 'budget' || t.place === 'escrow').reduce((n, t) => n + t.color.amount, 0)

/** Why the firing breaks the net, or null. Asked before firing, and again by `verify`. */
function broken(transition: string, actor: string, taskId: string, { in: taken, test, out }: Parts): string | null {
  // Reading a chain of mandates, or several finished calls, is one kind of arc.
  const fits = SHAPES[kindOf(transition)]?.some(([i, t, o]) => sameBag(places(taken), i) && sameBag([...new Set(places(test))], t) && sameBag(places(out), o))
  if (!fits) return 'arcs do not fit the transition'
  if ([...taken, ...test, ...out].some((t) => t.color.task !== undefined && t.color.task !== taskId)) return 'token belongs to another task'
  // Child first.
  const chain = test.filter((t) => t.place === 'mandate').map((t) => t.color)
  if (chain.some((m, i) => m.parent !== (chain[i + 1]?.id ?? null))) return 'delegation chain is incomplete'
  const color = (tokens: Token[], place: string): Color => tokens.find((t) => t.place === place)!.color
  const unless = (ok: boolean, problem: string) => (ok ? null : problem)
  const conserved = money(taken) === money(out) && out.every((t) => t.place !== 'budget' || t.color.amount >= 0)

  switch (kindOf(transition)) {
    case 'request': return unless(color(out, 'task').requester === actor, 'requester mismatch')
    case 'approve': return unless(color(test, 'task').requester === actor, 'only the requester approves')
    case 'delegate': {
      const [approval, mandate] = [color(taken, 'approval'), color(out, 'mandate')]
      return unless(approval.grantee === mandate.delegate && approval.approver === actor && money(out) === mandate.max, 'approval does not cover this')
    }
    case 'subdelegate': {
      const child = color(out, 'mandate')
      if (chain[0].delegate !== actor || child.parent !== chain[0].id) return 'only the holder may delegate'
      if (child.tools.some((t: string) => !chain[0].tools.includes(t))) return 'child adds tools'
      return unless(conserved, 'budget is not conserved')
    }
    case 'deposit': return unless(chain[0].delegate === actor, 'delegation belongs to someone else') ?? unless(conserved, 'budget is not conserved')
    case 'call': return unless(chain[0].delegate === actor && chain[0].tools.includes(transition.slice('call:'.length)), 'call is outside the delegation')
    case 'return':
    case 'receipt': return unless(taken[0].color.callee === actor && out[0].color.intent === taken[0].color.intent, 'answer is not from the callee')
    case 'unknown': return unless(taken[0].color.caller === actor && out[0].color.intent === taken[0].color.intent, 'only the caller can time out')
    case 'verdict': return unless(color(test, 'escrow').evaluator === actor, 'not the evaluator')
    case 'settle': {
      const [escrow, paid] = [color(taken, 'escrow'), color(out, 'paid')]
      if (color(taken, 'verdict').passed !== true) return 'no passing verdict'
      return unless(escrow.amount === paid.amount && escrow.payee === paid.payee && escrow.payer === actor, 'payout differs from the escrow')
    }
    case 'refund': {
      const [escrow, back] = [color(taken, 'escrow'), color(out, 'refunded')]
      return unless(escrow.amount === back.amount && escrow.requester === back.payee && escrow.payer === actor, 'refund differs from the escrow')
    }
    case 'revoke': return unless(color(taken, 'mandate').issuer === actor, 'only the issuer revokes')
    default: return 'no such transition'
  }
}

export class PetriAdapter extends SqlAdapter implements Adapter {
  readonly id = 'B'
  readonly concepts = new Set<Concept>(['approval', 'delegation', 'receipt', 'intent', 'payee', 'escrow'])
  constructor(path?: string) {
    super(SCHEMA, path)
  }

  /** Live tokens, newest first. */
  #live(where: 'ref' | 'task_id', place: string, value: string): Token[] {
    return this.db
      .all<{ id: number; place: string; key: string; ref: string; color: string }>(
        `SELECT * FROM token t WHERE place = ? AND ${where} = ? AND NOT EXISTS (SELECT 1 FROM arc WHERE token_id = t.id AND dir = 'in') ORDER BY id DESC`, place, value)
      .map((t) => ({ ...t, color: JSON.parse(t.color) as Color }))
  }
  #one(place: string, value: string | null | undefined, where: 'ref' | 'task_id' = 'ref'): Token {
    const [token] = value ? this.#live(where, place, value) : []
    if (!token) throw new RuleViolation(`no live ${place} token for ${value}`)
    return token
  }
  #chain(mandate: string | null | undefined): Token[] {
    const chain = [this.#one('mandate', mandate)]
    while (chain[chain.length - 1].color.parent) chain.push(this.#one('mandate', chain[chain.length - 1].color.parent))
    return chain
  }

  /** Null for an op the net has no transition for. */
  #parts(op: Op): Parts | null {
    const task = op.taskId
    const token = (place: string, ref: string, color: Color, key = ref): Token => ({ place, ref, key, color })
    const budget = (mandate: string, amount: number) => token('budget', mandate, { amount }, `${mandate}#${op.id}`)
    switch (op.kind) {
      case 'request': return { in: [], test: [], out: [token('task', task, { task, requester: op.actor })] }
      case 'approve': return { in: [], test: [this.#one('task', task)], out: [token('approval', op.approvalId!, { approver: op.actor, grantee: op.delegate })] }
      case 'delegate': {
        const parent = op.parentMandateId ?? null
        const mandate = token('mandate', op.mandateId!, { id: op.mandateId, parent, issuer: op.actor, delegate: op.delegate, tools: op.tools, max: op.maxMicro })
        if (!parent) return { in: [this.#one('approval', op.approvalId)], test: [], out: [mandate, budget(op.mandateId!, op.maxMicro!)] }
        const test = this.#chain(parent)
        const from = this.#one('budget', parent)
        return { in: [from], test, out: [mandate, budget(op.mandateId!, op.maxMicro!), budget(parent, from.color.amount - op.maxMicro!)] }
      }
      case 'deposit': {
        const test = [this.#one('task', task), ...this.#chain(op.mandateId)]
        const from = this.#one('budget', op.mandateId)
        const escrow = { task, amount: op.amount, requester: op.requester, payee: op.payee, evaluator: op.evaluator, payer: op.actor }
        return { in: [from], test, out: [budget(op.mandateId!, from.color.amount - op.amount!), token('escrow', op.escrowId!, escrow)] }
      }
      case 'call': {
        const open = { task, intent: op.intentId, caller: op.actor, callee: op.callee, nonce: op.nonce }
        return { in: [], test: [this.#one('task', task), ...this.#chain(op.mandateId)], out: [token('call_open', op.intentId!, open)] }
      }
      case 'return':
      case 'unknown':
      case 'receipt': {
        const waiting = op.kind === 'receipt' ? ['call_open', 'call_unknown'] : ['call_open']
        const [open] = waiting.flatMap((place) => this.#live('ref', place, op.intentId!))
        if (!open) throw new RuleViolation(`call ${op.intentId} is not waiting for an answer`)
        if (op.nonce && op.nonce !== open.color.nonce) throw new RuleViolation('answer is for another nonce')
        return { in: [open], test: [], out: [token(op.kind === 'unknown' ? 'call_unknown' : 'call_done', op.intentId!, { ...open.color, receipt: op.receiptId })] }
      }
      case 'verdict': {
        const test = [this.#one('escrow', task, 'task_id'), ...this.#live('task_id', 'call_done', task)]
        return { in: [], test, out: [token('verdict', task, { task, passed: op.passed })] }
      }
      case 'settle': {
        const paid = token('paid', op.escrowId!, { task, amount: op.amount, payee: op.payee })
        return { in: [this.#one('escrow', op.escrowId), this.#one('verdict', task)], test: [], out: [paid] }
      }
      case 'refund': return { in: [this.#one('escrow', op.escrowId)], test: [], out: [token('refunded', op.escrowId!, { task, amount: op.amount, payee: op.payee })] }
      case 'revoke': return { in: [this.#one('mandate', op.mandateId)], test: [], out: [token('revoked', op.mandateId!, {})] }
      case 'disclose': return null
    }
  }

  protected bind(op: Op) {
    const parts = this.#parts(op)
    if (!parts) return () => 'inexpressible' as const
    const transition = activityOf(op)
    const problem = broken(transition, op.actor, op.taskId, parts)
    if (problem) throw new RuleViolation(problem)
    return () => {
      const { db } = this
      const { lastInsertRowid } = db.run('INSERT INTO firing (id, transition, task_id, actor, ts) VALUES (?, ?, ?, ?, ?)', op.id, transition, op.taskId, op.actor, op.ts)
      const arc = (token: number, dir: keyof Parts) => db.run('INSERT INTO arc VALUES (?, ?, ?)', Number(lastInsertRowid), token, dir)
      for (const t of parts.in) arc(t.id!, 'in')
      for (const t of parts.test) {
        if (db.get(`SELECT 1 FROM arc WHERE token_id = ? AND dir = 'in'`, t.id!)) throw new RuleViolation('a token it reads was consumed meanwhile')
        arc(t.id!, 'test')
      }
      for (const t of parts.out) {
        const made = db.run('INSERT INTO token (place, key, ref, task_id, color) VALUES (?, ?, ?, ?, ?)', t.place, t.key!, t.ref, op.taskId, JSON.stringify(t.color))
        arc(Number(made.lastInsertRowid), 'out')
      }
      return 'accepted' as const
    }
  }

  /** Play every firing again, in time order, from an empty net. */
  async verify() {
    const problems: string[] = []
    const tokens = new Map(this.db.all<{ id: number; place: string; ref: string; color: string }>('SELECT * FROM token').map((t) => [t.id, { ...t, color: JSON.parse(t.color) as Color }]))
    const arcs = this.#arcs()
    const live = new Set<number>()
    const produced = new Set<number>()
    for (const f of this.db.all<Firing>('SELECT * FROM firing ORDER BY ts, seq')) {
      const parts: Parts = { in: [], test: [], out: [] }
      for (const { token_id, dir } of arcs.get(f.seq) ?? []) {
        const token = tokens.get(token_id)
        if (!token) problems.push(`${f.id}: token ${token_id} is missing`)
        else parts[dir].push(token)
        if (dir !== 'out' && !live.has(token_id)) problems.push(`${f.id}: token ${token_id} was not there`)
      }
      parts.test = childFirst(parts.test)
      const problem = broken(f.transition, f.actor, f.task_id, parts)
      if (problem) problems.push(`${f.id}: ${problem}`)
      for (const { token_id, dir } of arcs.get(f.seq) ?? []) {
        if (dir === 'in') live.delete(token_id)
        if (dir === 'out') {
          live.add(token_id)
          produced.add(token_id)
        }
      }
    }
    for (const id of tokens.keys()) if (!produced.has(id)) problems.push(`token ${id} came from nowhere`)
    return problems
  }
  #arcs() {
    const arcs = new Map<number, { token_id: number; dir: keyof Parts }[]>()
    for (const a of this.db.all<{ firing_seq: number; token_id: number; dir: keyof Parts }>('SELECT * FROM arc')) {
      const list = arcs.get(a.firing_seq)
      if (list) list.push(a)
      else arcs.set(a.firing_seq, [a])
    }
    return arcs
  }

  tamper(id: TamperId): boolean {
    const { t1, t2, m1, es1, es2 } = ids(0)
    const { db } = this
    const seq = (op: string) => db.get<{ seq: number }>('SELECT seq FROM firing WHERE id = ?', op)!.seq
    const drop = (op: string) => {
      const firing = seq(op)
      db.run(`DELETE FROM token WHERE id IN (SELECT token_id FROM arc WHERE firing_seq = ? AND dir = 'out')`, firing)
      db.run('DELETE FROM arc WHERE firing_seq = ?', firing)
      db.run('DELETE FROM firing WHERE seq = ?', firing)
    }
    const add = (place: string, key: string, amount: number) =>
      db.run(`UPDATE token SET color = json_set(color, '$.amount', json_extract(color, '$.amount') + ?) WHERE place = ? AND key = ?`, amount, place, key)
    switch (id) {
      case 'M1a': db.run(`UPDATE firing SET actor = 'mallory' WHERE id = ?`, `${t1}/deposit`); break
      case 'M1b': add('escrow', es1, 100_000); break
      case 'M2a': this.rewriteEverywhere('orchestrator', 'mallory'); break
      case 'M2b':
        // Escrow and payout up, every later budget of m1 down by the same.
        add('escrow', es1, 100_000)
        add('paid', es1, 100_000)
        add('budget', `${m1}#${t1}/deposit`, -100_000)
        add('budget', `${m1}#${t2}/deposit`, -100_000)
        break
      case 'M3a': drop(`${t1}/receipt`); break
      case 'M3b': db.run(`DELETE FROM arc WHERE firing_seq = ? AND dir = 'in'`, seq(`${t1}/receipt`)); break
      case 'M4': drop(`${t1}/settle`); break
      case 'M5': swapTimes(db, 'firing', `${t1}/deposit`, `${t1}/settle`); break
      case 'M6a': {
        // A token has one consumer, so settlement and refund trade escrows.
        const escrow = (key: string) => db.get<{ id: number }>(`SELECT id FROM token WHERE place = 'escrow' AND key = ?`, key)!.id
        const [a, b] = [escrow(es1), escrow(es2)]
        db.run(`DELETE FROM arc WHERE dir = 'in' AND token_id IN (?, ?)`, a, b)
        db.run(`INSERT INTO arc VALUES (?, ?, 'in'), (?, ?, 'in')`, seq(`${t1}/settle`), b, seq(`${t2}/refund`), a)
        break
      }
      case 'M6b': return false
      case 'M7': break
    }
    return true
  }

  async timeline(taskId: string) {
    const rows = this.db.all<{ ts: number; type: string; actor: string }>('SELECT ts, transition AS type, actor FROM firing WHERE task_id = ? ORDER BY ts', taskId)
    const final = this.db.get<{ place: string }>(`SELECT place FROM token WHERE task_id = ? AND place IN ('paid', 'refunded')`, taskId)?.place
    const state = final === undefined ? lastPhase(rows.map((r) => r.type)) : final === 'paid' ? 'settled' : 'refunded'
    return { basis: 'native' as const, value: { timeline: rows.map((r) => ({ ...r })), state } }
  }
  /** Every sub-delegation reads its parent's mandate token. CROSS JOIN fixes SQLite's join order, which otherwise starts from the largest table. */
  #descendants(root: string) {
    return this.db
      .all<{ id: string }>(
        `WITH RECURSIVE tree(id) AS (SELECT ? UNION SELECT c.ref FROM tree CROSS JOIN token p ON p.place = 'mandate' AND p.ref = tree.id
           CROSS JOIN arc r ON r.token_id = p.id AND r.dir = 'test' CROSS JOIN arc o ON o.firing_seq = r.firing_seq AND o.dir = 'out'
           CROSS JOIN token c ON c.id = o.token_id AND c.place = 'mandate') SELECT id FROM tree`, root)
      .map((r) => r.id)
  }
  async sharing(root: string) {
    const rows = this.#descendants(root).flatMap((m) =>
      this.db.all<{ task: string; op: string }>(
        `SELECT DISTINCT f.task_id AS task, f.id AS op FROM token t CROSS JOIN arc a ON a.token_id = t.id CROSS JOIN firing f ON f.seq = a.firing_seq WHERE t.place = 'mandate' AND t.ref = ?`, m))
    return { basis: 'native' as const, value: { tasks: sorted(rows.map((r) => r.task)), events: sorted(rows.map((r) => r.op)) } }
  }
  async totals(root: string) {
    const value = { settled: 0, refunded: 0 }
    for (const m of this.#descendants(root)) {
      const rows = this.db.all<{ place: string; amount: number }>(
        `SELECT p.place, json_extract(p.color, '$.amount') AS amount FROM token b CROSS JOIN arc o ON o.token_id = b.id AND o.dir = 'out'
         CROSS JOIN arc x ON x.firing_seq = o.firing_seq AND x.dir = 'out' CROSS JOIN token e ON e.id = x.token_id AND e.place = 'escrow'
         CROSS JOIN token p ON p.ref = e.ref AND p.place IN ('paid', 'refunded') WHERE b.place = 'budget' AND b.ref = ?`, m)
      for (const r of rows) value[r.place === 'paid' ? 'settled' : 'refunded'] += r.amount
    }
    return { basis: 'native' as const, value }
  }
  async lineage() {
    return null
  }
  /** A call must have read a mandate token, and nothing it read may have been consumed earlier. */
  async illegalCalls() {
    const rows = this.db.all<{ id: string }>(
      `SELECT f.id FROM firing f WHERE f.transition LIKE 'call:%' AND (
         NOT EXISTS (SELECT 1 FROM arc a JOIN token t ON t.id = a.token_id AND t.place = 'mandate' WHERE a.firing_seq = f.seq AND a.dir = 'test')
         OR EXISTS (SELECT 1 FROM arc a JOIN arc c ON c.token_id = a.token_id AND c.dir = 'in' WHERE a.firing_seq = f.seq AND a.dir = 'test' AND c.firing_seq < f.seq))`)
    return { basis: 'native' as const, value: sorted(rows.map((r) => r.id)) }
  }
  async before(taskId: string, root: string, ts: number) {
    /** Tokens produced before `ts` and not consumed before it. */
    const marking = (place: string, column: 'ref' | 'task_id', value: string) =>
      this.db.all<{ color: string }>(
        `SELECT t.color FROM token t JOIN arc o ON o.token_id = t.id AND o.dir = 'out' JOIN firing p ON p.seq = o.firing_seq AND p.ts < ?
         WHERE t.place = ? AND t.${column} = ?
           AND NOT EXISTS (SELECT 1 FROM arc i JOIN firing c ON c.seq = i.firing_seq WHERE i.token_id = t.id AND i.dir = 'in' AND c.ts < ?)`, ts, place, value, ts)
    const fired = this.db.all<{ type: string }>('SELECT transition AS type FROM firing WHERE task_id = ? AND ts < ? ORDER BY ts', taskId, ts)
    return {
      basis: 'native' as const,
      value: {
        phase: lastPhase(fired.map((f) => f.type)),
        held: marking('escrow', 'task_id', taskId).reduce((n, t) => n + (JSON.parse(t.color) as Color).amount, 0),
        mandates: sorted(this.#descendants(root).filter((m) => marking('mandate', 'ref', m).length > 0)),
      },
    }
  }

  project(taskId: string): Projection {
    const rows = this.db.all<Firing>('SELECT * FROM firing WHERE task_id = ? ORDER BY ts', taskId)
    const escrow = this.db.get<{ color: string }>(`SELECT color FROM token WHERE task_id = ? AND place = 'escrow'`, taskId)
    const color = escrow && (JSON.parse(escrow.color) as Color)
    return {
      events: rows.map((r) => {
        const tokens = this.db
          .all<{ id: number; dir: string; place: string; color: string }>('SELECT t.id, a.dir, t.place, t.color FROM arc a JOIN token t ON t.id = a.token_id WHERE a.firing_seq = ?', r.seq)
          .map((t) => ({ ...t, color: JSON.parse(t.color) as Color }))
        const out = tokens.filter((t) => t.dir === 'out')
        // The causes are the firings that made the tokens this one used.
        const parents = tokens
          .filter((t) => t.dir !== 'out')
          .flatMap((t) => this.db.get<{ id: string }>(`SELECT f.id FROM arc a JOIN firing f ON f.seq = a.firing_seq WHERE a.token_id = ? AND a.dir = 'out' AND f.task_id = ?`, t.id, taskId)?.id ?? [])
        return {
          opId: r.id, eventType: r.transition, actorId: r.actor, createdAt: r.ts, payload: out.map((t) => ({ place: t.place, color: t.color })),
          receiptId: (out.find((t) => t.color.receipt)?.color.receipt as string | undefined) ?? null, ...(parents.length ? { parentIds: sorted(parents) } : {}),
        }
      }),
      hyperedge: color
        ? { requesterId: color.requester, workerId: color.payee, evaluatorId: color.evaluator, bountyMicroUsdc: color.amount, status: lastPhase(rows.map((r) => r.transition))! }
        : null,
    }
  }
  exportOcel() {
    const tokens = new Map(this.db.all<{ id: number; place: string; ref: string; color: string }>('SELECT * FROM token').map((t) => [t.id, { ...t, color: JSON.parse(t.color) as Color }]))
    const arcs = this.#arcs()
    return toOcel(this.db.all<Firing>('SELECT * FROM firing ORDER BY ts').map((f) => {
      const found = new Map<string, [string, string, string]>()
      const add = (id: string | null | undefined, type: string, qualifier: string) => void (id && found.set(`${id}|${qualifier}`, [id, type, qualifier]))
      const kind = kindOf(f.transition)
      add(f.task_id, 'task', 'task')
      add(f.actor, 'agent', 'actor')
      let amount: number | undefined
      const used = (arcs.get(f.seq) ?? []).map(({ token_id, dir }) => ({ ...tokens.get(token_id)!, dir }))
      if (kind === 'call' || kind === 'deposit') add(childFirst(used.filter((t) => t.dir === 'test')).find((t) => t.place === 'mandate')?.ref, 'mandate', 'mandate')
      for (const t of used) {
        const made = t.dir === 'out'
        if (t.place === 'approval') {
          add(t.ref, 'approval', 'approval')
          if (made) add(t.color.grantee, 'agent', 'delegate')
        } else if (t.place === 'mandate' && t.dir !== 'test') {
          add(t.ref, 'mandate', 'mandate')
          if (made) {
            add(t.color.parent, 'mandate', 'parent')
            add(t.color.delegate, 'agent', 'delegate')
          }
        } else if (t.place === 'escrow' && t.dir !== 'test') {
          add(t.ref, 'escrow', 'escrow')
          if (made) add(t.color.payee, 'agent', 'payee')
          amount = t.color.amount
        } else if (t.place === 'paid' || t.place === 'refunded') {
          add(t.color.payee, 'agent', 'payee')
        } else if (t.place.startsWith('call_') && made) {
          add(t.ref, 'call', 'call')
          if (kind !== 'unknown') add(t.color.callee, 'agent', 'callee')
          add(t.color.receipt, 'receipt', 'receipt')
        }
      }
      return { id: f.id, type: f.transition, ts: f.ts, attributes: amount === undefined ? {} : { amount }, relations: [...found.values()] }
    }))
  }
}

/** Put the mandates of a chain in the order the guard expects, after everything else. */
function childFirst<T extends Token>(tokens: T[]): T[] {
  const chain = tokens.filter((t) => t.place === 'mandate')
  const ordered: T[] = []
  let next = chain.find((t) => !chain.some((o) => o.color.parent === t.color.id))
  while (next && ordered.length < chain.length) {
    const { parent } = next.color
    ordered.push(next)
    next = chain.find((t) => t.color.id === parent)
  }
  return [...tokens.filter((t) => t.place !== 'mandate'), ...ordered]
}
