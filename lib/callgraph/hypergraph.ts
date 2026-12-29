/**
 * Typed escrow hypergraph — one edge joins everyone around one escrow:
 * requester, worker and evaluator.
 *
 * In `independent_evaluator` mode those three must be different parties. This
 * compares ids; it cannot tell that two different ids have one owner.
 *
 * An edge describes an escrow. It moves no money, and the contract stays the
 * authority on status.
 */
import { and, asc, eq, sql } from 'drizzle-orm'
import { escrowHyperedge } from '@/lib/db/schema-trust'
import { isNonEmptyString } from '@/lib/trust/envelope'

export const ESCROW_MODES = ['hash_commit_reveal', 'independent_evaluator'] as const
export type EscrowMode = (typeof ESCROW_MODES)[number]

/** Mirrors `LaborMarketV2.Status`. */
export const ESCROW_STATUSES = ['open', 'accepted', 'submitted', 'completed', 'cancelled', 'disputed', 'refunded', 'expired'] as const
export type EscrowStatus = (typeof ESCROW_STATUSES)[number]

const FINAL: readonly string[] = ['completed', 'cancelled', 'refunded', 'expired']
/** Statuses an escrow can be in without anyone having taken the job. */
const WORKER_OPTIONAL: readonly string[] = ['open', 'cancelled', 'expired']

export interface EscrowHyperedge {
  edgeId: string
  taskId: string
  escrowAddress: string
  chainId: number
  mode: EscrowMode
  requesterId: string
  workerId: string | null
  evaluatorId: string | null
  bountyMicroUsdc: number
  specHash: string
  status: string
  challengeWindowSec: number
  createdAt: Date
  updatedAt: Date
}

export type CreateHyperedgeInput = Omit<EscrowHyperedge, 'edgeId' | 'workerId' | 'evaluatorId' | 'status' | 'createdAt' | 'updatedAt'> & {
  workerId?: string | null
  evaluatorId?: string | null
  status?: EscrowStatus
}

/** Everything else about an escrow is fixed when it is created. */
export interface HyperedgePatch {
  workerId?: string
  evaluatorId?: string
  status?: EscrowStatus
}

export interface HyperedgeStore {
  /** Atomic insert-if-absent. False when the edgeId is taken. */
  insert(edge: EscrowHyperedge): Promise<boolean>
  get(edgeId: string): Promise<EscrowHyperedge | null>
  listByTask(taskId: string): Promise<EscrowHyperedge[]>
  /** Write `next` only if parties and status still equal `previous`. */
  replace(previous: EscrowHyperedge, next: EscrowHyperedge): Promise<boolean>
  remove(edgeId: string): Promise<boolean>
}

export class HypergraphInvariantError extends Error {
  override readonly name = 'HypergraphInvariantError'
}

/** Ids are compared ignoring case and padding: a checksummed address and its
 *  lowercase form are one party. */
const sameParty = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const isId = (v: unknown): v is string => isNonEmptyString(v) && v.trim().length > 0
const isCount = (v: unknown, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max

/** Every broken invariant, empty when the edge is sound. Also meant for rows
 *  read back from storage, which may not have been written through here. */
export function hyperedgeViolations(edge: EscrowHyperedge): string[] {
  const errors: string[] = []
  const { requesterId, workerId, evaluatorId } = edge
  if (![edge.edgeId, edge.taskId, requesterId].every(isId)) errors.push('edgeId, taskId and requesterId are required')
  if (workerId !== null && !isId(workerId)) errors.push('workerId is blank')
  if (evaluatorId !== null && !isId(evaluatorId)) errors.push('evaluatorId is blank')
  if (!/^0x[0-9a-fA-F]{40}$/.test(edge.escrowAddress)) errors.push('escrowAddress is not an EVM address')
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(edge.specHash)) errors.push('specHash is not a 32-byte hex hash')
  if (!isCount(edge.chainId, 2 ** 31 - 1) || edge.chainId === 0) errors.push('chainId is invalid')
  if (!isCount(edge.bountyMicroUsdc)) errors.push('bountyMicroUsdc must be a non-negative integer')
  if (!isCount(edge.challengeWindowSec, 2 ** 31 - 1)) errors.push('challengeWindowSec must be a non-negative integer')
  if (!(ESCROW_STATUSES as readonly string[]).includes(edge.status)) errors.push(`unknown status "${edge.status}"`)
  else if (!isId(workerId) && !WORKER_OPTIONAL.includes(edge.status)) errors.push(`status "${edge.status}" requires a worker`)

  if (!(ESCROW_MODES as readonly string[]).includes(edge.mode)) errors.push(`unknown mode "${edge.mode}"`)
  if (edge.mode === 'independent_evaluator') {
    if (!isId(evaluatorId)) errors.push('independent_evaluator mode requires an evaluator')
    const clash = (a: unknown, b: unknown) => isId(a) && isId(b) && sameParty(a, b)
    if (clash(evaluatorId, requesterId)) errors.push('evaluator must not be the requester')
    if (clash(evaluatorId, workerId)) errors.push('evaluator must not be the worker')
    if (clash(workerId, requesterId)) errors.push('worker must not be the requester')
  }
  return errors
}

function assertSound(edge: EscrowHyperedge): void {
  const errors = hyperedgeViolations(edge)
  if (errors.length > 0) throw new HypergraphInvariantError(errors.join('; '))
}

/** One escrow per task: the id derives from the task, so the primary key
 *  refuses a second one even when two servers race. */
export const hyperedgeIdFor = (taskId: string) => `escrow:${taskId}`

export async function createHyperedge(store: HyperedgeStore, input: CreateHyperedgeInput): Promise<EscrowHyperedge> {
  const now = new Date()
  const edge: EscrowHyperedge = {
    edgeId: hyperedgeIdFor(input.taskId),
    taskId: input.taskId,
    escrowAddress: input.escrowAddress,
    chainId: input.chainId,
    mode: input.mode,
    requesterId: input.requesterId,
    workerId: input.workerId ?? null,
    evaluatorId: input.evaluatorId ?? null,
    bountyMicroUsdc: input.bountyMicroUsdc,
    specHash: input.specHash,
    status: input.status ?? 'open',
    challengeWindowSec: input.challengeWindowSec,
    createdAt: now,
    updatedAt: now,
  }
  assertSound(edge)
  if (!(await store.insert(edge))) throw new HypergraphInvariantError(`task ${edge.taskId} already has an escrow`)
  return edge
}

export const getHyperedge = (store: HyperedgeStore, edgeId: string) => store.get(edgeId)
export const listHyperedgesByTask = (store: HyperedgeStore, taskId: string) => store.listByTask(taskId)

/** Parties can be filled in but never swapped, and a final status is final. */
export async function updateHyperedge(store: HyperedgeStore, edgeId: string, patch: HyperedgePatch): Promise<EscrowHyperedge> {
  const previous = await store.get(edgeId)
  if (!previous) throw new HypergraphInvariantError(`no hyperedge ${edgeId}`)
  for (const party of ['workerId', 'evaluatorId'] as const) {
    if (patch[party] !== undefined && previous[party] !== null && patch[party] !== previous[party]) {
      throw new HypergraphInvariantError(`${party} is already set and cannot change`)
    }
  }
  if (FINAL.includes(previous.status)) throw new HypergraphInvariantError(`escrow is already ${previous.status}`)
  if (patch.status === 'open' && previous.status !== 'open') throw new HypergraphInvariantError('an escrow cannot be reopened')

  const next: EscrowHyperedge = {
    ...previous,
    workerId: patch.workerId ?? previous.workerId,
    evaluatorId: patch.evaluatorId ?? previous.evaluatorId,
    status: patch.status ?? previous.status,
    updatedAt: new Date(),
  }
  assertSound(next)
  if (!(await store.replace(previous, next))) throw new HypergraphInvariantError('hyperedge changed concurrently; read it again')
  return next
}

export const deleteHyperedge = (store: HyperedgeStore, edgeId: string) => store.remove(edgeId)

// ── stores ─────────────────────────────────────────────────────────────────

/** For tests and local tools. Copies on the way in and out, like a database. */
export function createMemoryHyperedgeStore(): HyperedgeStore {
  const rows = new Map<string, EscrowHyperedge>()
  return {
    async insert(edge) {
      if (rows.has(edge.edgeId)) return false
      rows.set(edge.edgeId, structuredClone(edge))
      return true
    },
    async get(edgeId) {
      return structuredClone(rows.get(edgeId) ?? null)
    },
    async listByTask(taskId) {
      return structuredClone([...rows.values()].filter((e) => e.taskId === taskId))
    },
    async replace(previous, next) {
      const row = rows.get(previous.edgeId)
      if (!row || row.status !== previous.status || row.workerId !== previous.workerId || row.evaluatorId !== previous.evaluatorId) return false
      rows.set(previous.edgeId, structuredClone(next))
      return true
    },
    async remove(edgeId) {
      return rows.delete(edgeId)
    },
  }
}

const database = async () => (await import('@/lib/db')).db

/** Requires scripts/migrations/20261229_trust_stack.sql. */
export const postgresHyperedgeStore: HyperedgeStore = {
  async insert(edge) {
    const rows = await (await database())
      .insert(escrowHyperedge)
      .values(edge)
      .onConflictDoNothing()
      .returning({ edgeId: escrowHyperedge.edgeId })
    return rows.length > 0
  },
  async get(edgeId) {
    const [row] = await (await database()).select().from(escrowHyperedge).where(eq(escrowHyperedge.edgeId, edgeId))
    return row ?? null
  },
  async listByTask(taskId) {
    return (await database())
      .select()
      .from(escrowHyperedge)
      .where(eq(escrowHyperedge.taskId, taskId))
      .orderBy(asc(escrowHyperedge.createdAt), asc(escrowHyperedge.edgeId))
  },
  async replace(previous, next) {
    const rows = await (await database())
      .update(escrowHyperedge)
      .set({ workerId: next.workerId, evaluatorId: next.evaluatorId, status: next.status, updatedAt: next.updatedAt })
      .where(
        and(
          eq(escrowHyperedge.edgeId, previous.edgeId),
          eq(escrowHyperedge.status, previous.status),
          sql`${escrowHyperedge.workerId} IS NOT DISTINCT FROM ${previous.workerId}`,
          sql`${escrowHyperedge.evaluatorId} IS NOT DISTINCT FROM ${previous.evaluatorId}`,
        ),
      )
      .returning({ edgeId: escrowHyperedge.edgeId })
    return rows.length > 0
  },
  async remove(edgeId) {
    const rows = await (await database())
      .delete(escrowHyperedge)
      .where(eq(escrowHyperedge.edgeId, edgeId))
      .returning({ edgeId: escrowHyperedge.edgeId })
    return rows.length > 0
  },
}
