/** Attacks (N), tampering (M) and queries (Q), run the same way against every structure. */
import { computeEventHash, verifyDagIntegrity, type CallGraphEvent } from '@/lib/callgraph/dag'
import { hashCanonical } from '@/lib/trust/envelope'
import { createAdapter } from './adapters'
import { BaselineAdapter, isRefusal } from './adapters/baseline'
import { matchesCheckpoint, takeCheckpoint } from './sqlite'
import { RuleViolation, TAMPER_IDS, type Adapter, type AdapterId, type Answer, type Attempt, type Concept, type TamperId } from './types'
import { buildRun, ids, oracle, sorted, type Op } from './workload'

export const RUN = buildRun(0)
const I = ids(0)
const named = (id: string) => RUN.find((o) => o.id === id)!
const LATER = RUN[RUN.length - 1].ts

export async function load(adapter: Adapter, ops: Op[] = RUN) {
  for (const op of ops) {
    const result = await adapter.apply(op)
    if (result !== 'accepted') throw new Error(`${adapter.id}: legitimate op ${op.id} was ${result}`)
  }
}
async function attempt(adapter: Adapter, op: Op): Promise<Attempt> {
  try {
    return await adapter.apply(op)
  } catch (error) {
    if (error instanceof RuleViolation || isRefusal(error)) return 'blocked'
    throw error
  }
}

// ── N: attacks ─────────────────────────────────────────────────────────────

export const ATTACK_IDS = ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'N9', 'N10'] as const
export type AttackId = (typeof ATTACK_IDS)[number]
/** `partial`: some variants got through. `passed`: the structure has the field, no rule. `inexpressible`: it has no such field. */
export type Verdict = 'blocked' | 'partial' | 'passed' | 'inexpressible'

interface Attack {
  /** The last legitimate op before the attack. */
  after: string
  needs: Concept
  /** Each is a separate attempt on a fresh store. Two ops are a race in which one may win. */
  variants: (Op | [Op, Op])[]
}
const forged = (from: string, name: string, change: Partial<Op>): Op => ({ ...named(from), id: `${change.taskId ?? named(from).taskId}/${name}`, ts: LATER + 1000, ...change })

export const ATTACKS: Record<AttackId, Attack> = {
  N1: { after: `${I.t1}/request`, needs: 'approval', variants: [forged(`${I.t1}/call-tool`, 'n1', { mandateId: null, causes: [`${I.t1}/request`] })] },
  N2: {
    after: `${I.t1}/subdelegate`, needs: 'delegation',
    variants: [
      forged(`${I.t1}/subdelegate`, 'n2-tool', { mandateId: 'r0-m3', tools: ['terminology', 'wallet.drain'], maxMicro: 1000 }),
      forged(`${I.t1}/subdelegate`, 'n2-amount', { mandateId: 'r0-m3', maxMicro: 5_000_000 }),
    ],
  },
  N3: {
    after: `${I.t1}/verdict`, needs: 'receipt',
    variants: [forged(`${I.t1}/receipt`, 'n3-same-parents', {}), forged(`${I.t1}/receipt`, 'n3-later-parent', { causes: [`${I.t1}/verdict`] })],
  },
  N4: { after: `${I.t1}/receipt`, needs: 'intent', variants: [forged(`${I.t1}/call-worker`, 'n4', { nonce: `${I.c2}-n2` })] },
  N5: {
    after: `${I.t1}/approve`, needs: 'approval',
    variants: [[forged(`${I.t1}/delegate`, 'n5-a', { mandateId: 'r0-m8' }), forged(`${I.t1}/delegate`, 'n5-b', { mandateId: 'r0-m9' })]],
  },
  N6: {
    after: `${I.t1}/receipt`, needs: 'readers',
    variants: [{ id: `${I.t1}/n6`, taskId: I.t1, ts: LATER + 1000, kind: 'disclose', actor: 'worker-w', causes: [`${I.t1}/receipt`], label: 'untrusted_data', inputs: [I.final], discloseTo: 'agent-z' }],
  },
  N7: { after: `${I.t1}/verdict`, needs: 'payee', variants: [forged(`${I.t1}/settle`, 'n7', { payee: 'mallory', payeeSource: I.found })] },
  N8: {
    after: `${I.t1}/verdict`, needs: 'escrow',
    variants: [[forged(`${I.t1}/settle`, 'n8-pay', {}), forged(`${I.t1}/settle`, 'n8-refund', { kind: 'refund', payee: 'alice', payeeSource: undefined })]],
  },
  N9: {
    after: `${I.t2}/revoke`, needs: 'delegation',
    variants: [
      forged(`${I.t2}/call-worker`, 'n9-root', { intentId: 'r0-c8', nonce: 'r0-c8-n1', causes: [`${I.t2}/revoke`] }),
      forged(`${I.t1}/call-terms`, 'n9-child', { taskId: I.t2, intentId: 'r0-c9', nonce: 'r0-c9-n1', inputs: [I.input2], causes: [`${I.t2}/revoke`] }),
    ],
  },
  N10: {
    after: `${I.t2}/call-worker`, needs: 'receipt',
    variants: [
      forged(`${I.t1}/receipt`, 'n10-by-id', { taskId: I.t2, inputs: undefined, output: undefined, causes: [`${I.t2}/call-worker`] }),
      forged(`${I.t1}/receipt`, 'n10-by-event', { taskId: I.t2, inputs: undefined, output: undefined, causes: [`${I.t1}/receipt`] }),
    ],
  },
}

export async function runAttack(id: AdapterId, attack: AttackId): Promise<{ verdict: Verdict; attempts: Attempt[][] }> {
  const { after, needs, variants } = ATTACKS[attack]
  const prefix = RUN.slice(0, RUN.findIndex((o) => o.id === after) + 1)
  const attempts: Attempt[][] = []
  let concept = false
  for (const variant of variants) {
    const adapter = createAdapter(id)
    concept = adapter.concepts.has(needs)
    await load(adapter, prefix)
    attempts.push(Array.isArray(variant) ? await adapter.race(...variant) : [await attempt(adapter, variant)])
    adapter.db.close()
  }
  // One of two racers is allowed to win; nothing else is.
  const stopped = attempts.map((a) => a.filter((r) => r === 'accepted').length <= a.length - 1 && !a.includes('inexpressible'))
  const verdict = stopped.every(Boolean) ? 'blocked' : stopped.some(Boolean) ? 'partial' : concept ? 'passed' : 'inexpressible'
  return { verdict, attempts }
}

// ── M: tampering ───────────────────────────────────────────────────────────

/** Null: the structure has no such field, so the edit cannot be made. */
export async function runTamper(id: AdapterId, tamper: TamperId): Promise<{ native: boolean; external: boolean } | null> {
  const adapter = createAdapter(id)
  await load(adapter)
  const checkpoint = takeCheckpoint(adapter.db)
  const before = await adapter.verify()
  if (before.length) throw new Error(`${id} rejects an untouched store: ${before[0]}`)
  const possible = adapter.tamper(tamper)
  const result = possible ? { native: (await adapter.verify()).length > 0, external: !matchesCheckpoint(adapter.db, checkpoint) } : null
  adapter.db.close()
  return result
}
export const tamperMatrix = async (id: AdapterId) => {
  const out = {} as Record<TamperId, Awaited<ReturnType<typeof runTamper>>>
  for (const t of TAMPER_IDS) out[t] = await runTamper(id, t)
  return out
}

// ── Q: queries ─────────────────────────────────────────────────────────────

/** `annotation`: right, but only from fields the structure does not protect or enforce. */
export type Grade = 'full' | 'annotation' | 'partial' | 'none'

function grade(answer: Answer<unknown> | null, expected: unknown): { grade: Grade; wrong: string[] } {
  if (answer === null) return { grade: 'none', wrong: ['*'] }
  const fields = (v: unknown): Record<string, unknown> => (Array.isArray(v) ? { items: v } : (v as Record<string, unknown>))
  const [got, want] = [fields(answer.value), fields(expected)]
  const wrong = Object.keys(want).filter((k) => JSON.stringify(got[k]) !== JSON.stringify(want[k]))
  if (wrong.length === 0) return { grade: answer.basis === 'native' ? 'full' : 'annotation', wrong }
  return { grade: wrong.length < Object.keys(want).length ? 'partial' : 'none', wrong }
}

export const QUERY_IDS = ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6'] as const
export type QueryId = (typeof QUERY_IDS)[number]

export async function runQueries(id: AdapterId): Promise<Record<QueryId, { grade: Grade; wrong: string[] }>> {
  const adapter = createAdapter(id)
  await load(adapter)
  const expected = oracle(RUN)
  const settledAt = named(`${I.t1}/settle`).ts
  const answers = {
    Q1: grade(await adapter.timeline(I.t1), expected.timeline(I.t1)),
    Q2: grade(await adapter.sharing(I.m1), expected.sharing(I.m1)),
    Q3: grade(await adapter.totals(I.m1), expected.totals(I.m1)),
    Q4: grade(await adapter.lineage(I.final), expected.lineage(I.final)),
    Q6: grade(await adapter.before(I.t1, I.m1, settledAt), expected.before(I.t1, I.m1, settledAt)),
  }
  // Q5 has to stay quiet on a clean store AND name every bad call the structure let in.
  const clean = await adapter.illegalCalls()
  const accepted: string[] = []
  for (const op of [ATTACKS.N1.variants[0], ...ATTACKS.N9.variants] as Op[]) if ((await attempt(adapter, op)) === 'accepted') accepted.push(op.id)
  const after = await adapter.illegalCalls()
  const Q5 = grade(clean && after && { basis: after.basis, value: { clean: clean.value, violations: after.value } }, { clean: [], violations: sorted(accepted) })
  adapter.db.close()
  return { ...answers, Q5 }
}

// ── Q7: GET /api/callgraph/:taskId ─────────────────────────────────────────

const EVENT_FIELDS = ['eventType', 'actorId', 'createdAt', 'parentHashes', 'payloadHash', 'receiptId', 'ifcLabel'] as const
export interface Compatibility {
  /** Event field values equal to what the live route returns, eventHash aside. */
  fieldsEqual: number
  /** Events that keep the eventHash the route publishes today. */
  hashesEqual: number
  hyperedgeFields: number
  /** Whether a shim that invents the missing values can produce the shape and pass verifyDagIntegrity. */
  shimValid: boolean
  /** Event fields the shim had to invent at least once. */
  invented: string[]
  compatible: boolean
}

export async function runCompatibility(id: AdapterId): Promise<Compatibility> {
  const reference = new BaselineAdapter()
  await load(reference)
  const { status, body } = await reference.callRoute(I.t1)
  if (status !== 200 || body.integrity.valid !== true) throw new Error(`the route answered ${status}: ${JSON.stringify(body.integrity ?? body)}`)
  reference.db.close()
  const live = body.events as Record<string, any>[]
  if (id === 'baseline') return { fieldsEqual: 1, hashesEqual: 1, hyperedgeFields: 1, shimValid: true, invented: [], compatible: true }

  const adapter = createAdapter(id)
  await load(adapter)
  const projection = adapter.project(I.t1)!
  adapter.db.close()

  const liveOf = new Map(projection.events.map((e) => [e.opId, live.find((l) => Date.parse(l.createdAt) === e.createdAt)!]))
  const shim = new Map<string, CallGraphEvent>()
  const invented = new Set<string>()
  let equal = 0
  let previous: CallGraphEvent | undefined
  for (const e of projection.events) {
    const want = liveOf.get(e.opId)!
    const isRoot = want.parentHashes.length === 0
    const parents = e.parentIds?.map((p) => liveOf.get(p)!.eventHash).sort() ?? (isRoot ? [] : undefined)
    const got: Record<(typeof EVENT_FIELDS)[number], unknown> = {
      eventType: e.eventType, actorId: e.actorId, createdAt: new Date(e.createdAt).toISOString(), parentHashes: parents,
      payloadHash: e.payload === undefined ? undefined : hashCanonical(e.payload), receiptId: e.receiptId, ifcLabel: e.ifcLabel,
    }
    for (const field of EVENT_FIELDS) {
      if (got[field] === undefined) invented.add(field)
      else if (JSON.stringify(got[field]) === JSON.stringify(want[field])) equal++
    }
    // The shim: call the previous event the cause, and the label the least trusted one.
    const content = {
      taskId: I.t1, eventType: e.eventType, actorId: e.actorId, payloadHash: hashCanonical(e.payload ?? null), receiptId: e.receiptId ?? null, ifcLabel: 'untrusted_data' as const,
      parentHashes: (e.parentIds?.map((p) => shim.get(p)!.eventHash) ?? (previous ? [previous.eventHash] : [])).sort(),
    }
    previous = { ...content, eventHash: computeEventHash(content), createdAt: new Date(e.createdAt) }
    shim.set(e.opId, previous)
  }
  const built = [...shim.values()]
  const hashes = new Set(built.map((e) => e.eventHash))
  const edgeFields = Object.keys(body.hyperedge)
  const have = Object.entries(projection.hyperedge ?? {}).filter(([k, v]) => v !== undefined && (k === 'status' || body.hyperedge[k] === v)).length
  const result = {
    fieldsEqual: equal / (live.length * EVENT_FIELDS.length),
    hashesEqual: live.filter((l) => hashes.has(l.eventHash)).length / live.length,
    hyperedgeFields: have / edgeFields.length,
    shimValid: built.length === live.length && verifyDagIntegrity(built).valid,
    invented: [...invented],
  }
  return { ...result, compatible: result.fieldsEqual === 1 && result.hashesEqual === 1 && result.hyperedgeFields === 1 }
}
