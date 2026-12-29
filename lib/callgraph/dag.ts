/**
 * Causal Merkle DAG — what happened on a task, and because of what.
 *
 * Each event is named by the SHA-256 of its own content, parent hashes
 * included, so changing an event breaks every link below it. Taint labels are
 * part of that content and only ever rise from parent to child.
 *
 * What a valid graph does NOT say. The hashes are not signatures: someone who
 * can rewrite the whole ledger can recompute all of them, and a dropped leaf
 * leaves no gap behind. To rule those out, compare against an event hash you
 * recorded elsewhere, or follow `receiptId` to a signed receipt.
 */
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { callGraphEvent, IFC_LABELS } from '@/lib/db/schema-trust'
import { hashCanonical, isNonEmptyString, isRecord, isSha256Hex } from '@/lib/trust/envelope'
import { joinLabels, type TaintLabel } from '@/lib/trust/ifc'

export interface CallGraphEventContent {
  taskId: string
  eventType: string
  actorId: string
  /** [] for a root event. Order is part of the hash. */
  parentHashes: string[]
  /** SHA-256 of the canonical payload. */
  payloadHash: string
  receiptId?: string | null
  ifcLabel: TaintLabel
}

export interface CallGraphEvent extends CallGraphEventContent {
  eventHash: string
  receiptId: string | null
  /** Annotations. NOT covered by the hash, so never evidence. */
  metadata?: Record<string, unknown> | null
  /** When the ledger stored it. Not covered by the hash either. */
  createdAt?: Date
}

export type AppendEventInput = Omit<CallGraphEventContent, 'parentHashes' | 'payloadHash'> & {
  parentHashes?: readonly string[]
  metadata?: Record<string, unknown>
} & ({ payload: unknown; payloadHash?: undefined } | { payloadHash: string; payload?: undefined })

export interface CallGraphStore {
  /** Atomic insert-if-absent. False when the hash is already recorded. */
  insert(event: CallGraphEvent): Promise<boolean>
  find(taskId: string, eventHashes: readonly string[]): Promise<CallGraphEvent[]>
  listByTask(taskId: string): Promise<CallGraphEvent[]>
  /** The task's newest events, newest first. */
  recent(taskId: string, limit: number): Promise<CallGraphEvent[]>
}

export interface DagIntegrity {
  valid: boolean
  errors: string[]
}

export class CallGraphError extends Error {
  override readonly name = 'CallGraphError'
}

export function computeEventHash(e: CallGraphEventContent): string {
  return hashCanonical({
    taskId: e.taskId,
    eventType: e.eventType,
    actorId: e.actorId,
    parentHashes: e.parentHashes,
    payloadHash: e.payloadHash,
    receiptId: e.receiptId ?? null,
    ifcLabel: e.ifcLabel,
  })
}

function isWellFormed(e: unknown): e is CallGraphEventContent {
  return (
    isRecord(e) &&
    [e.taskId, e.eventType, e.actorId].every(isNonEmptyString) &&
    Array.isArray(e.parentHashes) &&
    e.parentHashes.every(isSha256Hex) &&
    isSha256Hex(e.payloadHash) &&
    (e.receiptId === undefined || e.receiptId === null || isNonEmptyString(e.receiptId)) &&
    (IFC_LABELS as readonly unknown[]).includes(e.ifcLabel)
  )
}

/**
 * Record an event. `ifcLabel` is what the writer claims for its own data; the
 * stored label is that joined with every parent's. Appending the same content
 * twice returns the event already stored.
 */
export async function appendCallGraphEvent(store: CallGraphStore, input: AppendEventInput): Promise<CallGraphEvent> {
  if ((input.payload === undefined) === (input.payloadHash === undefined)) {
    throw new CallGraphError('pass exactly one of payload or payloadHash')
  }
  // Sorted and deduplicated: the same set of causes is the same event.
  const parentHashes = [...new Set(input.parentHashes ?? [])].sort()
  const content = {
    taskId: input.taskId,
    eventType: input.eventType,
    actorId: input.actorId,
    parentHashes,
    payloadHash: input.payloadHash ?? hashCanonical(input.payload),
    receiptId: input.receiptId ?? null,
    ifcLabel: input.ifcLabel,
  }
  if (!isWellFormed(content)) throw new CallGraphError('event is missing or has invalid fields')

  const parents = new Map(
    (parentHashes.length ? await store.find(content.taskId, parentHashes) : []).map((p) => [p.eventHash, p]),
  )
  for (const hash of parentHashes) {
    const parent = parents.get(hash)
    if (!parent || parent.taskId !== content.taskId) throw new CallGraphError(`parent ${hash} is not recorded for this task`)
    // A parent whose label was lowered in place would launder its taint here.
    if (!isWellFormed(parent) || computeEventHash(parent) !== hash) throw new CallGraphError(`parent ${hash} fails its own hash`)
    content.ifcLabel = joinLabels(content.ifcLabel, parent.ifcLabel)
  }

  const event: CallGraphEvent = {
    ...content,
    eventHash: computeEventHash(content),
    metadata: input.metadata ?? null,
    createdAt: new Date(),
  }
  if (await store.insert(event)) return event
  const [existing] = await store.find(event.taskId, [event.eventHash])
  if (!existing) throw new CallGraphError('event was neither inserted nor found')
  return existing
}

/**
 * Check one task's complete event set. Pure: needs no store, clock or key, and
 * never throws for bad input. An empty set is not valid, it proves nothing.
 */
export function verifyDagIntegrity(events: readonly CallGraphEvent[]): DagIntegrity {
  if (!Array.isArray(events) || events.length === 0) return { valid: false, errors: ['no events to verify'] }
  const errors: string[] = []
  const byHash = new Map<string, CallGraphEvent>()

  events.forEach((event: CallGraphEvent, i) => {
    if (!isWellFormed(event) || !isSha256Hex(event.eventHash)) {
      errors.push(`event #${i}: missing or invalid fields`)
      return
    }
    if (byHash.has(event.eventHash)) errors.push(`${event.eventHash}: duplicate event`)
    if (computeEventHash(event) !== event.eventHash) errors.push(`${event.eventHash}: content does not match eventHash`)
    byHash.set(event.eventHash, event)
  })

  const taskIds = new Set([...byHash.values()].map((e) => e.taskId))
  if (taskIds.size > 1) errors.push('events belong to more than one task')

  const children = new Map<string, string[]>()
  const waitingOn = new Map<string, number>()
  for (const [hash, event] of byHash) {
    let known = 0
    for (const parentHash of new Set(event.parentHashes)) {
      const parent = byHash.get(parentHash)
      if (!parent) {
        errors.push(`${hash}: parent ${parentHash} is missing`)
        continue
      }
      known++
      children.set(parentHash, [...(children.get(parentHash) ?? []), hash])
      if (joinLabels(event.ifcLabel, parent.ifcLabel) !== event.ifcLabel) {
        errors.push(`${hash}: label ${event.ifcLabel} is more trusted than parent ${parentHash} (${parent.ifcLabel})`)
      }
    }
    waitingOn.set(hash, known)
  }

  // Kahn's algorithm: whatever never becomes ready sits on, or below, a cycle.
  const ready = [...waitingOn].filter(([, n]) => n === 0).map(([hash]) => hash)
  let visited = 0
  while (ready.length > 0) {
    const hash = ready.pop()!
    visited++
    for (const child of children.get(hash) ?? []) {
      const left = waitingOn.get(child)! - 1
      waitingOn.set(child, left)
      if (left === 0) ready.push(child)
    }
  }
  if (visited !== byHash.size) errors.push('parent links form a cycle')

  return { valid: errors.length === 0, errors }
}

// ── stores ─────────────────────────────────────────────────────────────────

/** For tests and local tools. Copies on the way in and out, like a database. */
export function createMemoryCallGraphStore(): CallGraphStore {
  const rows = new Map<string, CallGraphEvent>()
  return {
    async insert(event) {
      if (rows.has(event.eventHash)) return false
      rows.set(event.eventHash, structuredClone(event))
      return true
    },
    async find(taskId, eventHashes) {
      return structuredClone([...rows.values()].filter((e) => e.taskId === taskId && eventHashes.includes(e.eventHash)))
    },
    async listByTask(taskId) {
      return structuredClone([...rows.values()].filter((e) => e.taskId === taskId))
    },
    async recent(taskId, limit) {
      return structuredClone([...rows.values()].filter((e) => e.taskId === taskId).reverse().slice(0, limit))
    },
  }
}

// Imported on use, so verifying a graph never loads the database client.
const database = async () => (await import('@/lib/db')).db

/** Requires scripts/migrations/20261229_trust_stack.sql. */
export const postgresCallGraphStore: CallGraphStore = {
  async insert(event) {
    const rows = await (await database())
      .insert(callGraphEvent)
      .values(event)
      .onConflictDoNothing()
      .returning({ eventHash: callGraphEvent.eventHash })
    return rows.length > 0
  },
  async find(taskId, eventHashes) {
    return (await database())
      .select()
      .from(callGraphEvent)
      .where(and(eq(callGraphEvent.taskId, taskId), inArray(callGraphEvent.eventHash, [...eventHashes])))
  },
  async listByTask(taskId) {
    return (await database())
      .select()
      .from(callGraphEvent)
      .where(eq(callGraphEvent.taskId, taskId))
      .orderBy(asc(callGraphEvent.createdAt), asc(callGraphEvent.eventHash))
  },
  async recent(taskId, limit) {
    return (await database())
      .select()
      .from(callGraphEvent)
      .where(eq(callGraphEvent.taskId, taskId))
      .orderBy(desc(callGraphEvent.createdAt), desc(callGraphEvent.eventHash))
      .limit(limit)
  },
}
