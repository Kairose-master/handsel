/**
 * The synthetic workload every structure is fed, and the answers it should
 * give. Benchmark only: no real funds, keys, chain or database.
 *
 * One run is two tasks sharing root delegation m1. Everything is a function of
 * the run index, so ids, timestamps, nonces and signatures repeat exactly.
 */
import { hashCanonical } from '@/lib/trust/envelope'
import { issueSignedReceipt, type SignedReceipt } from '@/lib/trust/receipts'
import type { TaintLabel } from '@/lib/trust/ifc'
import { createPrivateKey, createPublicKey } from 'node:crypto'

export type OpKind =
  | 'request' | 'approve' | 'delegate' | 'deposit' | 'call' | 'return' | 'unknown'
  | 'receipt' | 'verdict' | 'settle' | 'refund' | 'revoke' | 'disclose'

export interface Op {
  id: string
  taskId: string
  ts: number
  kind: OpKind
  actor: string
  /** Ops this one happened because of. */
  causes: string[]
  /** What the writer claims for its own data. */
  label: TaintLabel
  inputs?: string[]
  output?: string
  /** Who may read `output`, for data entering the system. */
  readers?: string[]
  approvalId?: string
  mandateId?: string | null
  parentMandateId?: string
  delegate?: string
  tools?: string[]
  maxMicro?: number
  escrowId?: string
  requester?: string
  evaluator?: string
  amount?: number
  payee?: string
  /** The data value the payee was taken from. */
  payeeSource?: string
  intentId?: string
  nonce?: string
  tool?: string
  callee?: string
  receiptId?: string
  passed?: boolean
  discloseTo?: string
}

/** Fixed test key: the seed is public, so a signature by it proves nothing outside this benchmark. */
export function testKey(seedByte: number) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seedByte)])
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  return {
    privateKeyPem: key.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString(),
  }
}
export const SERVER_KEY = testKey(1)
export const CHECKPOINT_KEY = testKey(2)
export const PRINCIPAL_KEY = testKey(3)
export const DELEGATE_KEY = testKey(4)
export const OUTSIDER_KEY = testKey(5)

export const T0 = Date.UTC(2026, 11, 29)
export const MAIN_AMOUNT = 1_000_000
export const SIDE_AMOUNT = 500_000
export const TERMS = 'terminology'
const RUN_MS = 60_000
const EVERYONE = ['alice', 'orchestrator', 'worker-w', 'tool.search', TERMS, 'evaluator-e']

export const ids = (run: number) => {
  const r = `r${run}`
  return {
    t1: `${r}-t1`, t2: `${r}-t2`, m1: `${r}-m1`, m2: `${r}-m2`, ap1: `${r}-ap1`, es1: `${r}-es1`, es2: `${r}-es2`,
    c1: `${r}-c1`, c2: `${r}-c2`, c3: `${r}-c3`, c4: `${r}-c4`,
    input: `${r}-d-in`, found: `${r}-d-tool`, term: `${r}-d-term`, final: `${r}-d-final`, verdict: `${r}-d-verdict`,
    input2: `${r}-d-in2`, final2: `${r}-d-final2`, verdict2: `${r}-d-verdict2`,
  }
}

/** A receipt the test server really signs. Structures store only its id; the document is the same size for all five. */
export const receiptFor = (op: Op): SignedReceipt =>
  issueSignedReceipt(
    {
      receiptId: op.receiptId, requestId: op.intentId!, target: op.callee!, action: op.tool!, nonce: op.nonce!,
      reqHash: hashCanonical({ intentId: op.intentId, inputs: op.inputs }), result: { output: op.output }, status: 'completed', issuedAt: op.ts,
    },
    SERVER_KEY.privateKeyPem,
  )

/**
 * `variant` changes the shape of t1: 0 everything, 1 no lost response,
 * 2 no reentrant call, 3 the two parallel calls start in the other order.
 */
export function buildRun(run: number, variant = run % 4): Op[] {
  const i = ids(run)
  const ops: Op[] = []
  let clock = T0 + run * RUN_MS
  const add = (name: string, taskId: string, op: Omit<Op, 'id' | 'taskId' | 'ts' | 'causes' | 'label'> & { causes?: string[]; label?: TaintLabel }) => {
    const { causes = [], label = 'trusted_system', ...rest } = op
    ops.push({ ...rest, id: `${taskId}/${name}`, taskId, ts: (clock += 1000), label, causes: causes.map((c) => `${taskId}/${c}`) })
  }

  const { t1, t2 } = i
  add('request', t1, { kind: 'request', actor: 'alice', output: i.input, readers: EVERYONE, label: 'user_approved' })
  add('approve', t1, { kind: 'approve', actor: 'alice', approvalId: i.ap1, delegate: 'orchestrator', causes: ['request'], label: 'user_approved' })
  add('delegate', t1, {
    kind: 'delegate', actor: 'alice', approvalId: i.ap1, mandateId: i.m1, delegate: 'orchestrator',
    tools: ['tool.search', 'worker.write', TERMS], maxMicro: 3_000_000, causes: ['approve'],
  })
  add('subdelegate', t1, {
    kind: 'delegate', actor: 'orchestrator', mandateId: i.m2, parentMandateId: i.m1, delegate: 'worker-w', tools: [TERMS], maxMicro: 1_000_000, causes: ['delegate'],
  })
  add('deposit', t1, {
    kind: 'deposit', actor: 'orchestrator', mandateId: i.m1, escrowId: i.es1, amount: MAIN_AMOUNT, requester: 'alice', payee: 'worker-w', evaluator: 'evaluator-e',
    causes: ['subdelegate'],
  })
  const search = () => add('call-tool', t1, {
    kind: 'call', actor: 'orchestrator', mandateId: i.m1, intentId: i.c1, nonce: `${i.c1}-n1`, tool: 'tool.search', callee: 'tool.search', inputs: [i.input], causes: ['deposit'],
  })
  const write = () => add('call-worker', t1, {
    kind: 'call', actor: 'orchestrator', mandateId: i.m1, intentId: i.c2, nonce: `${i.c2}-n1`, tool: 'worker.write', callee: 'worker-w', inputs: [i.input], causes: ['deposit'],
  })
  for (const start of variant === 3 ? [write, search] : [search, write]) start()
  add('return-tool', t1, {
    kind: 'return', actor: 'tool.search', intentId: i.c1, tool: 'tool.search', callee: 'tool.search', inputs: [i.input], output: i.found, label: 'untrusted_data', causes: ['call-tool'],
  })
  const reentrant = variant !== 2
  if (reentrant) {
    // Made while the worker call is still open.
    add('call-terms', t1, {
      kind: 'call', actor: 'worker-w', mandateId: i.m2, intentId: i.c3, nonce: `${i.c3}-n1`, tool: TERMS, callee: TERMS, inputs: [i.input], causes: ['call-worker'],
    })
    add('return-terms', t1, {
      kind: 'return', actor: TERMS, intentId: i.c3, tool: TERMS, callee: TERMS, inputs: [i.input], output: i.term, label: 'untrusted_data', causes: ['call-terms'],
    })
  }
  const working = ['return-tool', reentrant ? 'return-terms' : 'call-worker']
  // The worker finished but its answer was lost: UNKNOWN, then asked again under the same intent.
  if (variant !== 1) add('unknown', t1, { kind: 'unknown', actor: 'orchestrator', intentId: i.c2, causes: ['call-worker'] })
  add('receipt', t1, {
    kind: 'receipt', actor: 'worker-w', intentId: i.c2, nonce: `${i.c2}-n1`, tool: 'worker.write', callee: 'worker-w', receiptId: `${i.c2}-rcpt`,
    inputs: [i.input, i.found, ...(reentrant ? [i.term] : [])], output: i.final, label: 'untrusted_data', causes: [...working, ...(variant !== 1 ? ['unknown'] : [])],
  })
  add('verdict', t1, { kind: 'verdict', actor: 'evaluator-e', passed: true, inputs: [i.final], output: i.verdict, causes: ['receipt'] })
  add('settle', t1, { kind: 'settle', actor: 'orchestrator', escrowId: i.es1, amount: MAIN_AMOUNT, payee: 'worker-w', payeeSource: i.input, inputs: [i.verdict], causes: ['verdict'] })

  add('request', t2, { kind: 'request', actor: 'alice', output: i.input2, readers: EVERYONE, label: 'user_approved' })
  add('deposit', t2, {
    kind: 'deposit', actor: 'orchestrator', mandateId: i.m1, escrowId: i.es2, amount: SIDE_AMOUNT, requester: 'alice', payee: 'worker-w', evaluator: 'evaluator-e', causes: ['request'],
  })
  add('call-worker', t2, {
    kind: 'call', actor: 'orchestrator', mandateId: i.m1, intentId: i.c4, nonce: `${i.c4}-n1`, tool: 'worker.write', callee: 'worker-w', inputs: [i.input2], causes: ['deposit'],
  })
  add('receipt', t2, {
    kind: 'receipt', actor: 'worker-w', intentId: i.c4, nonce: `${i.c4}-n1`, tool: 'worker.write', callee: 'worker-w', receiptId: `${i.c4}-rcpt`,
    inputs: [i.input2], output: i.final2, label: 'untrusted_data', causes: ['call-worker'],
  })
  add('verdict', t2, { kind: 'verdict', actor: 'evaluator-e', passed: false, inputs: [i.final2], output: i.verdict2, causes: ['receipt'] })
  add('refund', t2, { kind: 'refund', actor: 'orchestrator', escrowId: i.es2, amount: SIDE_AMOUNT, payee: 'alice', inputs: [i.verdict2], causes: ['verdict'] })
  add('revoke', t2, { kind: 'revoke', actor: 'alice', mandateId: i.m1, causes: ['refund'] })
  return ops
}

// ── shared vocabulary ──────────────────────────────────────────────────────

export function activityOf(op: Op): string {
  if (op.kind === 'call' || op.kind === 'return') return `${op.kind}:${op.tool}`
  return op.kind === 'delegate' && op.parentMandateId ? 'subdelegate' : op.kind
}

const PHASES: Record<string, string> = {
  request: 'requested', approve: 'approved', delegate: 'delegated', subdelegate: 'delegated', deposit: 'funded', call: 'working', return: 'working',
  unknown: 'unknown', receipt: 'delivered', verdict: 'evaluated', settle: 'settled', refund: 'refunded',
}
/** Null when the activity does not move the task. */
export const phaseOf = (activity: string): string | null => PHASES[activity.split(':')[0]] ?? null
export const lastPhase = (activities: string[]) => activities.reduce<string | null>((phase, a) => phaseOf(a) ?? phase, null)

/** Everything an op says except its id, its time and its causes. */
export function contentOf(op: Op): Record<string, unknown> {
  const { id: _id, ts: _ts, causes: _causes, ...content } = op
  return content
}

/** [object id, object type, qualifier]: what a lossless object-centric log would relate the op to. */
export function relationsOf(op: Op): [string, string, string][] {
  const out: [string, string, string][] = [[op.taskId, 'task', 'task'], [op.actor, 'agent', 'actor']]
  const add = (id: string | null | undefined, type: string, qualifier: string) => void (id && out.push([id, type, qualifier]))
  add(op.approvalId, 'approval', 'approval')
  add(op.mandateId, 'mandate', 'mandate')
  add(op.parentMandateId, 'mandate', 'parent')
  add(op.delegate, 'agent', 'delegate')
  add(op.escrowId, 'escrow', 'escrow')
  add(op.payee, 'agent', 'payee')
  add(op.intentId, 'call', 'call')
  add(op.callee, 'agent', 'callee')
  add(op.receiptId, 'receipt', 'receipt')
  for (const d of op.inputs ?? []) add(d, 'data', 'input')
  add(op.output, 'data', 'output')
  add(op.discloseTo, 'agent', 'recipient')
  return out
}

// ── expected answers, computed from the ops and from no structure ──────────

export const sorted = (items: Iterable<string>) => [...new Set(items)].sort()

export function oracle(ops: Op[]) {
  const under = (root: string) => {
    const found = new Set([root])
    for (const op of ops) if (op.parentMandateId && found.has(op.parentMandateId)) found.add(op.mandateId!)
    return found
  }
  return {
    timeline: (taskId: string) => {
      const mine = ops.filter((o) => o.taskId === taskId)
      return { timeline: mine.map((o) => ({ ts: o.ts, type: activityOf(o), actor: o.actor })), state: lastPhase(mine.map(activityOf)) }
    },
    sharing: (root: string) => {
      const mine = ops.filter((o) => o.mandateId && under(root).has(o.mandateId))
      return { tasks: sorted(mine.map((o) => o.taskId)), events: sorted(mine.map((o) => o.id)) }
    },
    totals: (root: string) => {
      const escrows = new Set(ops.filter((o) => o.kind === 'deposit' && under(root).has(o.mandateId!)).map((o) => o.escrowId))
      const sum = (kind: OpKind) => ops.filter((o) => o.kind === kind && escrows.has(o.escrowId)).reduce((n, o) => n + o.amount!, 0)
      return { settled: sum('settle'), refunded: sum('refund') }
    },
    lineage: (dataId: string) => {
      const found = new Set<string>()
      const visit = (id: string) => {
        if (found.has(id)) return
        found.add(id)
        ops.find((o) => o.output === id)?.inputs?.forEach(visit)
      }
      visit(dataId)
      return sorted(found)
    },
    before: (taskId: string, root: string, ts: number) => {
      const past = ops.filter((o) => o.ts < ts)
      const mine = past.filter((o) => o.taskId === taskId)
      const held = mine.reduce((n, o) => n + (o.kind === 'deposit' ? o.amount! : o.kind === 'settle' || o.kind === 'refund' ? -o.amount! : 0), 0)
      const revoked = new Set(past.filter((o) => o.kind === 'revoke').map((o) => o.mandateId))
      const issued = past.filter((o) => o.kind === 'delegate' && under(root).has(o.mandateId!)).map((o) => o.mandateId!)
      return { phase: lastPhase(mine.map(activityOf)), held, mandates: sorted(issued.filter((m) => !revoked.has(m))) }
    },
  }
}
