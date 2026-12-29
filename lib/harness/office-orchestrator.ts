/**
 * Room dispatch for a multi-agent office, with no server-side room.
 *
 * The requester signs a dispatch naming all three participants and their keys.
 * Whoever does the work signs a receipt linking back to that dispatch's hash.
 * Correlating the two needs only the two objects and the requester key the
 * caller already trusts, so any instance can do it.
 *
 * Every event names its parents by hash, which makes the room a Merkle DAG:
 * changing any earlier event changes every hash after it.
 */
import type { KeyObject } from 'node:crypto'
import {
  HANUL_HARNESS_VERSION,
  HARNESS_MAX_SKEW_MS,
  SIGNING_DOMAINS,
  fail,
  isHarnessId,
  isPublicKey,
  isRecord,
  publicKeyOf,
  signStatement,
  statementHash,
  verifyStatement,
  type Failure,
  type Signed,
} from '@/lib/harness/hanul-protocol'

export const ROOM_ROLES = ['requester', 'worker', 'evaluator'] as const
export type RoomRole = (typeof ROOM_ROLES)[number]

/** `untrusted_data` may inform an agent but must never instruct it. */
export const IFC_LABELS = ['trusted', 'untrusted_data'] as const
export type IfcLabel = (typeof IFC_LABELS)[number]

export const MAX_PARENT_EVENTS = 64

export type RoomTaskEnvelope = {
  version: typeof HANUL_HARNESS_VERSION
  roomId: string
  taskId: string
  /** Hashes of the events this one follows; empty only at a room's root. */
  parentEventHashes: string[]
  /** Which participant this dispatch asks to act. */
  assignedRole: RoomRole
  ifcLabel: IfcLabel
  requesterAgentId: string
  workerAgentId: string
  evaluatorAgentId: string
  requesterPublicKey: string
  workerPublicKey: string
  evaluatorPublicKey: string
  /** `sha256:<hex>` of the brief, which travels separately. */
  taskHash: string
  issuedAt: number
  expiresAt: number
}

export type RoomTaskReceipt = {
  version: typeof HANUL_HARNESS_VERSION
  roomId: string
  taskId: string
  /** Must include the dispatch's own hash. */
  parentEventHashes: string[]
  role: RoomRole
  agentId: string
  resultHash: string
  /** Only an evaluator may set this. Null means no verdict was reached. */
  passed: boolean | null
  completedAt: number
}

export type RoomErrorCode =
  | 'malformed'
  | 'self_evaluation'
  | 'invalid_signature'
  | 'untrusted_requester'
  | 'receipt_mismatch'
  | 'unlinked_receipt'
  | 'outside_window'
  | 'indeterminate_verdict'

const isHash = (v: unknown): v is string => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v)
const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
const isHashList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= MAX_PARENT_EVENTS && v.every(isHash) && new Set(v).size === v.length

/** Case-insensitive, because an EVM address has more than one spelling. */
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The evaluator must be neither party, by id AND by key. Two ids on one key
 *  are one agent. This cannot see two keys under one operator; that is
 *  lib/economic-identity.ts's question. */
export function evaluatorSeparationProblem(
  e: Pick<
    RoomTaskEnvelope,
    | 'requesterAgentId' | 'workerAgentId' | 'evaluatorAgentId'
    | 'requesterPublicKey' | 'workerPublicKey' | 'evaluatorPublicKey'
  >,
): string | null {
  if (sameId(e.evaluatorAgentId, e.workerAgentId) || e.evaluatorPublicKey === e.workerPublicKey) {
    return 'The evaluator is the worker.'
  }
  if (sameId(e.evaluatorAgentId, e.requesterAgentId) || e.evaluatorPublicKey === e.requesterPublicKey) {
    return 'The evaluator is the requester.'
  }
  return null
}

export function validateRoomTaskEnvelope(raw: unknown): { ok: true; envelope: RoomTaskEnvelope } | Failure<RoomErrorCode> {
  if (!isRecord(raw)) return fail('malformed', 'The dispatch is not an object.')
  const e = raw as RoomTaskEnvelope
  const wellFormed =
    e.version === HANUL_HARNESS_VERSION &&
    [e.roomId, e.taskId, e.requesterAgentId, e.workerAgentId, e.evaluatorAgentId].every(isHarnessId) &&
    [e.requesterPublicKey, e.workerPublicKey, e.evaluatorPublicKey].every(isPublicKey) &&
    ROOM_ROLES.includes(e.assignedRole) &&
    IFC_LABELS.includes(e.ifcLabel) &&
    isHashList(e.parentEventHashes) &&
    isHash(e.taskHash) &&
    isTime(e.issuedAt) &&
    isTime(e.expiresAt) &&
    e.expiresAt > e.issuedAt
  if (!wellFormed) return fail('malformed', 'The dispatch has missing or malformed fields.')
  const conflict = evaluatorSeparationProblem(e)
  return conflict ? fail('self_evaluation', conflict) : { ok: true, envelope: e }
}

const unsigned = <T extends object>(statement: T): Omit<T, 'signature'> => {
  const { signature: _signature, ...body } = statement as T & { signature?: unknown }
  return body as Omit<T, 'signature'>
}

/** Same hash with or without the signature attached. */
export const dispatchHashOf = (e: RoomTaskEnvelope): string => statementHash(SIGNING_DOMAINS.dispatch, unsigned(e))
export const receiptHashOf = (r: RoomTaskReceipt): string => statementHash(SIGNING_DOMAINS.receipt, unsigned(r))

/** Throws rather than sign a dispatch the other side would refuse. */
export function createRoomDispatch(
  input: Omit<RoomTaskEnvelope, 'version' | 'requesterPublicKey'>,
  requesterKey: KeyObject,
): Signed<RoomTaskEnvelope> {
  const checked = validateRoomTaskEnvelope({
    ...input,
    version: HANUL_HARNESS_VERSION,
    requesterPublicKey: publicKeyOf(requesterKey),
  })
  if (!checked.ok) throw new Error(`${checked.code}: ${checked.reason}`)
  return signStatement(SIGNING_DOMAINS.dispatch, checked.envelope, requesterKey)
}

export function createDispatchReceipt(
  dispatch: RoomTaskEnvelope,
  input: { resultHash: string; passed?: boolean | null; completedAt?: number; alsoFollows?: string[] },
  agentKey: KeyObject,
): Signed<RoomTaskReceipt> {
  const role = dispatch.assignedRole
  return signStatement(
    SIGNING_DOMAINS.receipt,
    {
      version: HANUL_HARNESS_VERSION,
      roomId: dispatch.roomId,
      taskId: dispatch.taskId,
      parentEventHashes: [dispatchHashOf(dispatch), ...(input.alsoFollows ?? [])],
      role,
      agentId: dispatch[`${role}AgentId`],
      resultHash: input.resultHash,
      passed: input.passed ?? null,
      completedAt: input.completedAt ?? Date.now(),
    },
    agentKey,
  )
}

export type Correlation = {
  ok: true
  role: RoomRole
  dispatchHash: string
  /** The parent hash for whatever event comes next in the room. */
  receiptHash: string
  /** Non-null only for an evaluator receipt. */
  passed: boolean | null
  /** A result is another agent's output, so it is always data. */
  ifcLabel: 'untrusted_data'
}

/**
 * Does this receipt answer this dispatch? `requesterPublicKey` comes from the
 * caller, not the envelope: otherwise anyone could mint a matching pair.
 */
export function correlateDispatchReceipt(
  dispatch: unknown,
  receipt: unknown,
  ctx: { requesterPublicKey: string; now?: number },
): Correlation | Failure<RoomErrorCode> {
  const checked = validateRoomTaskEnvelope(dispatch)
  if (!checked.ok) return checked
  const { envelope } = checked
  if (envelope.requesterPublicKey !== ctx.requesterPublicKey) {
    return fail('untrusted_requester', 'The dispatch was not issued by the expected requester.')
  }
  if (!verifyStatement(SIGNING_DOMAINS.dispatch, envelope, envelope.requesterPublicKey)) {
    return fail('invalid_signature', 'The dispatch signature does not verify.')
  }

  if (!isRecord(receipt)) return fail('malformed', 'The receipt is not an object.')
  const r = receipt as RoomTaskReceipt
  if (
    r.version !== HANUL_HARNESS_VERSION ||
    !isHashList(r.parentEventHashes) ||
    !isHash(r.resultHash) ||
    !isTime(r.completedAt) ||
    !(r.passed === null || typeof r.passed === 'boolean')
  ) {
    return fail('malformed', 'The receipt has missing or malformed fields.')
  }
  const role = envelope.assignedRole
  if (
    r.roomId !== envelope.roomId ||
    r.taskId !== envelope.taskId ||
    r.role !== role ||
    r.agentId !== envelope[`${role}AgentId`]
  ) {
    return fail('receipt_mismatch', 'The receipt is for a different room, task, role or agent.')
  }
  if (!verifyStatement(SIGNING_DOMAINS.receipt, r, envelope[`${role}PublicKey`])) {
    return fail('invalid_signature', 'The receipt was not signed by the assigned agent.')
  }
  const dispatchHash = dispatchHashOf(envelope)
  if (!r.parentEventHashes.includes(dispatchHash)) {
    return fail('unlinked_receipt', 'The receipt does not name this dispatch as a parent.')
  }
  if (
    r.completedAt < envelope.issuedAt - HARNESS_MAX_SKEW_MS ||
    r.completedAt > envelope.expiresAt ||
    r.completedAt > (ctx.now ?? Date.now()) + HARNESS_MAX_SKEW_MS
  ) {
    return fail('outside_window', 'The receipt is dated outside the dispatch window.')
  }
  if (role !== 'evaluator' && r.passed !== null) {
    return fail('self_evaluation', 'Only the evaluator may report a verdict.')
  }
  if (role === 'evaluator' && r.passed === null) {
    return fail('indeterminate_verdict', 'The evaluator reached no verdict, so nothing may settle on it.')
  }
  return { ok: true, role, dispatchHash, receiptHash: receiptHashOf(r), passed: r.passed, ifcLabel: 'untrusted_data' }
}
