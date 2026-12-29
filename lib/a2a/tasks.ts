/**
 * A2A tasks over JSON-RPC 2.0, without a server session.
 *
 * A task's whole state travels in a capsule the server signs with Ed25519 and
 * the client holds (`task.metadata.stateToken`). Any instance with the same
 * key can verify it. The client sends it back as `params.metadata.stateToken`.
 *
 * A signature alone cannot say a capsule is the LATEST one: after a cancel, the
 * older "submitted" capsule still verifies. So every transition is also
 * appended to a `TaskStore` ledger, and reads defer to it. If the ledger cannot
 * be reached the call fails instead of answering from a possibly stale token.
 *
 * Nothing here executes tasks. A task stays `submitted` until something calls
 * `advanceTask` and appends the result.
 */
import { createPrivateKey, createPublicKey, randomUUID, sign, verify, type KeyObject } from 'node:crypto'

export const TASK_STATES = ['submitted', 'working', 'input-required', 'completed', 'failed', 'canceled'] as const
export type TaskState = (typeof TASK_STATES)[number]

const TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  submitted: ['working', 'input-required', 'failed', 'canceled'],
  working: ['input-required', 'completed', 'failed', 'canceled'],
  'input-required': ['working', 'failed', 'canceled'],
  completed: [],
  failed: [],
  canceled: [],
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to)
}

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
} as const

export const MAX_SKEW_MS = 300_000
export const TASK_TTL_MS = 24 * 60 * 60 * 1000
const MAX_MESSAGE_BYTES = 32_768
const MAX_BATCH = 20

export type Part =
  | { type: 'text'; text: string }
  | { type: 'data'; data: Record<string, unknown> }
export type Message = { role: 'user' | 'agent'; parts: Part[] }

export type TaskCapsule = {
  v: 1
  /** The client's task id. Not unique across clients. */
  id: string
  /** Server-minted, constant across transitions; the ledger key. Two clients
   *  choosing the same `id` therefore cannot affect each other's task. */
  lineage: string
  seq: number
  sessionId: string
  agentId: string | null
  state: TaskState
  history: Message[]
  transitions: { state: TaskState; timestamp: string }[]
  /** Epoch ms. */
  updatedAt: number
  expiresAt: number
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

// ── Signing ────────────────────────────────────────────────────────────────

const SIGNING_DOMAIN = 'handsel.a2a.task.v1.'
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

/** `A2A_SIGNING_SEED`: 32 random bytes as 64 hex characters. */
function signingKey(): KeyObject {
  const seed = process.env.A2A_SIGNING_SEED?.trim() ?? ''
  if (!/^[0-9a-f]{64}$/i.test(seed)) throw new Error('A2A_SIGNING_SEED must be set to 64 hex characters')
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  })
}

/** Raw public key, base64url, or null when signing is not configured. */
export function a2aPublicKey(): string | null {
  try {
    return createPublicKey(signingKey()).export({ format: 'jwk' }).x ?? null
  } catch {
    return null
  }
}

export function signCapsule(capsule: TaskCapsule): string {
  const body = Buffer.from(JSON.stringify(capsule), 'utf8').toString('base64url')
  return `${body}.${sign(null, Buffer.from(SIGNING_DOMAIN + body), signingKey()).toString('base64url')}`
}

/** Verified capsule, or a throw. Never returns an unverified one. */
export function verifyCapsule(token: string, now = Date.now()): TaskCapsule {
  const key = createPublicKey(signingKey()) // misconfiguration is ours, not a bad token
  const invalid = () => new RpcError(RPC.INVALID_PARAMS, 'Invalid params: stateToken is not valid')
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra !== undefined) throw invalid()
  if (!verify(null, Buffer.from(SIGNING_DOMAIN + body), key, Buffer.from(signature, 'base64url'))) throw invalid()
  let capsule: TaskCapsule
  try {
    capsule = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  if (capsule.v !== 1 || !TASK_STATES.includes(capsule.state)) throw invalid()
  if (!(capsule.updatedAt <= now + MAX_SKEW_MS)) throw invalid()
  if (!(capsule.expiresAt > now)) throw new RpcError(RPC.INVALID_PARAMS, 'Invalid params: stateToken has expired')
  return capsule
}

/**
 * The next capsule in a task's life. Completing requires a passing verdict:
 * `false` and `null` (ungraded, indeterminate) both throw.
 */
export function advanceTask(
  capsule: TaskCapsule,
  to: TaskState,
  opts: { verdict?: { passed: boolean | null }; now?: number } = {},
): TaskCapsule {
  if (!canTransition(capsule.state, to)) throw new Error(`Illegal task transition: ${capsule.state} -> ${to}`)
  if (to === 'completed' && opts.verdict?.passed !== true) {
    throw new Error('A task can only complete on a passing verdict')
  }
  const now = opts.now ?? Date.now()
  return {
    ...capsule,
    seq: capsule.seq + 1,
    state: to,
    transitions: [...capsule.transitions, { state: to, timestamp: new Date(now).toISOString() }],
    updatedAt: now,
  }
}

// ── Ledger ─────────────────────────────────────────────────────────────────

export interface TaskStore {
  /** Token with the highest seq for this lineage, or null if never advanced. */
  latest(lineage: string): Promise<string | null>
  /** Append once per (lineage, seq). False when that seq is already taken. */
  append(entry: { lineage: string; seq: number; token: string }): Promise<boolean>
  /** Optional lookup by bare task id, for calls with no stateToken. An
   *  implementation must do its own authorization: ids are not secrets. */
  findById?(id: string): Promise<string | null>
}

/** Append-only Postgres ledger; self-migrating like lib/claim-ticket.ts. The
 *  primary key makes concurrent transitions first-writer-wins. */
export const postgresTaskStore: TaskStore = {
  async latest(lineage) {
    const pool = await ledger()
    const { rows } = await pool.query<{ token: string }>(
      `SELECT token FROM a2a_task_event WHERE lineage = $1 ORDER BY seq DESC LIMIT 1`,
      [lineage],
    )
    return rows[0]?.token ?? null
  },
  async append({ lineage, seq, token }) {
    const pool = await ledger()
    const res = await pool.query(
      `INSERT INTO a2a_task_event (lineage, seq, token) VALUES ($1, $2, $3) ON CONFLICT (lineage, seq) DO NOTHING`,
      [lineage, seq, token],
    )
    return (res.rowCount ?? 0) > 0
  },
}

async function ledger() {
  const { pool } = await import('@/lib/db')
  await pool.query(
    `CREATE TABLE IF NOT EXISTS a2a_task_event (
       lineage text NOT NULL,
       seq integer NOT NULL,
       token text NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (lineage, seq)
     )`,
  )
  return pool
}

// ── JSON-RPC ───────────────────────────────────────────────────────────────

export type RpcDeps = {
  store: TaskStore
  now?: () => number
  /** Agent the endpoint URL addressed (`?agentId=`), if any. */
  agentId?: string | null
  agentExists?: (id: string) => Promise<boolean>
}

type RpcId = string | number | null
export type RpcResponse = { jsonrpc: '2.0'; id: RpcId } & (
  | { result: unknown }
  | { error: { code: number; message: string } }
)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function rpcError(id: RpcId, code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function badParams(detail: string): RpcError {
  return new RpcError(RPC.INVALID_PARAMS, `Invalid params: ${detail}`)
}

function optionalId(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.length > 256) {
    throw badParams(`${key} must be a non-empty string of at most 256 characters`)
  }
  return value
}

/** Accepts both part spellings in the wild: `type` (A2A 0.1/0.2.0) and `kind`. */
function parseMessage(raw: unknown): Message {
  if (!isObject(raw) || raw.role !== 'user') throw badParams('message.role must be "user"')
  if (!Array.isArray(raw.parts) || raw.parts.length === 0) throw badParams('message.parts must be a non-empty array')
  const parts = raw.parts.map((part): Part => {
    const type = isObject(part) ? (part.type ?? part.kind) : undefined
    if (isObject(part) && type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      return { type: 'text', text: part.text }
    }
    if (isObject(part) && type === 'data' && isObject(part.data)) return { type: 'data', data: part.data }
    throw badParams('each message part must be non-empty text or a data object')
  })
  const message: Message = { role: 'user', parts }
  if (Buffer.byteLength(JSON.stringify(message)) > MAX_MESSAGE_BYTES) {
    throw badParams(`message exceeds ${MAX_MESSAGE_BYTES} bytes`)
  }
  return message
}

function present(capsule: TaskCapsule, token: string, historyLength?: number) {
  const history = historyLength === undefined ? capsule.history : historyLength === 0 ? [] : capsule.history.slice(-historyLength)
  return {
    id: capsule.id,
    sessionId: capsule.sessionId,
    status: { state: capsule.state, timestamp: new Date(capsule.updatedAt).toISOString() },
    history,
    artifacts: [],
    metadata: {
      stateToken: token,
      expiresAt: new Date(capsule.expiresAt).toISOString(),
      agentId: capsule.agentId,
      transitions: capsule.transitions,
    },
  }
}

async function sendTask(params: Record<string, unknown>, deps: RpcDeps, now: number) {
  if (isObject(params.metadata) && params.metadata.stateToken !== undefined) {
    throw badParams('continuing an existing task is not supported; send a new task without stateToken')
  }
  const id = optionalId(params, 'id') ?? randomUUID()
  const sessionId = optionalId(params, 'sessionId') ?? randomUUID()
  const message = parseMessage(params.message)
  const agentId = deps.agentId ?? null
  if (agentId !== null && !(await deps.agentExists?.(agentId))) throw badParams('unknown agentId')
  const capsule: TaskCapsule = {
    v: 1,
    id,
    lineage: randomUUID(),
    seq: 0,
    sessionId,
    agentId,
    state: 'submitted',
    history: [message],
    transitions: [{ state: 'submitted', timestamp: new Date(now).toISOString() }],
    updatedAt: now,
    expiresAt: now + TASK_TTL_MS,
  }
  return present(capsule, signCapsule(capsule))
}

/** Current state of the task the caller has proven access to. */
async function currentTask(params: Record<string, unknown>, deps: RpcDeps, now: number) {
  const id = optionalId(params, 'id')
  if (!id) throw badParams('id is required')
  const supplied = isObject(params.metadata) ? params.metadata.stateToken : undefined
  let token: string
  if (supplied === undefined) {
    if (!deps.store.findById) throw badParams('metadata.stateToken (returned by tasks/send) is required')
    const found = await deps.store.findById(id)
    if (!found) throw new RpcError(RPC.TASK_NOT_FOUND, 'Task not found')
    token = found
  } else {
    if (typeof supplied !== 'string') throw badParams('metadata.stateToken must be a string')
    token = supplied
  }
  const capsule = verifyCapsule(token, now)
  if (capsule.id !== id) throw badParams('stateToken belongs to a different task')

  const latestToken = await deps.store.latest(capsule.lineage)
  if (!latestToken) return { capsule, token }
  let latest: TaskCapsule
  try {
    latest = verifyCapsule(latestToken, now)
  } catch {
    throw new Error('ledger entry failed verification')
  }
  if (latest.lineage !== capsule.lineage || latest.id !== id) throw new Error('ledger entry belongs to another task')
  return latest.seq > capsule.seq ? { capsule: latest, token: latestToken } : { capsule, token }
}

async function getTask(params: Record<string, unknown>, deps: RpcDeps, now: number) {
  const n = params.historyLength
  if (n !== undefined && !(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) {
    throw badParams('historyLength must be a non-negative integer')
  }
  const { capsule, token } = await currentTask(params, deps, now)
  return present(capsule, token, n as number | undefined)
}

async function cancelTask(params: Record<string, unknown>, deps: RpcDeps, now: number) {
  const { capsule } = await currentTask(params, deps, now)
  if (!canTransition(capsule.state, 'canceled')) {
    throw new RpcError(RPC.TASK_NOT_CANCELABLE, `Task cannot be canceled from state ${capsule.state}`)
  }
  const next = advanceTask(capsule, 'canceled', { now })
  const token = signCapsule(next)
  if (!(await deps.store.append({ lineage: next.lineage, seq: next.seq, token }))) {
    throw new RpcError(RPC.TASK_NOT_CANCELABLE, 'Task changed state concurrently; read it again')
  }
  return present(next, token)
}

const METHODS = new Map([
  ['tasks/send', sendTask],
  ['tasks/get', getTask],
  ['tasks/cancel', cancelTask],
])

/** One request object. Null for a notification, which gets no response. */
async function handleOne(raw: unknown, deps: RpcDeps): Promise<RpcResponse | null> {
  const idOk =
    isObject(raw) && (raw.id === null || typeof raw.id === 'string' || (typeof raw.id === 'number' && Number.isFinite(raw.id)))
  const id = idOk ? (raw.id as RpcId) : null
  if (!isObject(raw) || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string' || (raw.id !== undefined && !idOk)) {
    return rpcError(id, RPC.INVALID_REQUEST, 'Invalid Request')
  }
  const reply = (response: RpcResponse) => (raw.id === undefined ? null : response)
  const method = METHODS.get(raw.method)
  if (!method) return reply(rpcError(id, RPC.METHOD_NOT_FOUND, 'Method not found'))
  try {
    if (!isObject(raw.params)) throw badParams('params must be an object')
    return reply({ jsonrpc: '2.0', id, result: await method(raw.params, deps, (deps.now ?? Date.now)()) })
  } catch (error) {
    if (error instanceof RpcError) return reply(rpcError(id, error.code, error.message))
    console.error('[a2a] request failed:', error) // detail stays server-side
    return reply(rpcError(id, RPC.INTERNAL_ERROR, 'Internal error'))
  }
}

/** Handle a parsed body, single or batch. Null means "send no content". */
export async function handleJsonRpc(body: unknown, deps: RpcDeps): Promise<RpcResponse | RpcResponse[] | null> {
  if (!Array.isArray(body)) return handleOne(body, deps)
  if (body.length === 0 || body.length > MAX_BATCH) {
    return rpcError(null, RPC.INVALID_REQUEST, `Invalid Request: a batch holds 1 to ${MAX_BATCH} requests`)
  }
  const responses: RpcResponse[] = []
  for (const item of body) {
    const response = await handleOne(item, deps)
    if (response) responses.push(response)
  }
  return responses.length > 0 ? responses : null
}
