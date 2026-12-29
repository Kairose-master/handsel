/**
 * Inbound A2A v1.0 and v0.3 (spec/inbound-a2a.md).
 *
 * A message from a stranger is authenticated and stored as a held thread. This
 * file has no path to execution or to a reply: those start in owner.ts.
 */
import { randomBytes } from 'node:crypto'
import { describeError } from '@/lib/db/describe-error'
import { checkPassport } from './passport'
import { replayGuard, type ReplayGuard } from './replay'
import { fetchPublicJson } from './safe-fetch'
import { pomiStore } from './storage'
import type { Inbox, PomiStore } from './store-types'
import { acceptText, appendUserTurn, cancel, openThread, type Thread } from './thread'
import { verifyInboundRequestToken, verifySignedAgentCard } from './vendor/inbound'
import { parseCompactJws } from './vendor/jws'

export const MAX_BODY_BYTES = 32 * 1024
const MAX_OPEN_PER_INBOX = 200
const MAX_OPEN_PER_CALLER = 10

const METHODS = {
  SendMessage: { op: 'send', version: '1.0' },
  GetTask: { op: 'get', version: '1.0' },
  CancelTask: { op: 'cancel', version: '1.0' },
  'message/send': { op: 'send', version: '0.3' },
  'tasks/get': { op: 'get', version: '0.3' },
  'tasks/cancel': { op: 'cancel', version: '0.3' },
} as const
type Version = '1.0' | '0.3'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const methodOf = (name: unknown) =>
  typeof name === 'string' && Object.hasOwn(METHODS, name) ? METHODS[name as keyof typeof METHODS] : null

/**
 * On the shared `/api/a2a` URL, does this request belong here rather than to
 * the older stateToken protocol? `tasks/get` and `tasks/cancel` exist in both:
 * the older one always carries a stateToken, this one always a Bearer token.
 */
export function isSignedA2ARequest(body: unknown, authorization: string | null): boolean {
  if (!isObject(body) || !methodOf(body.method)) return false
  if (body.method !== 'tasks/get' && body.method !== 'tasks/cancel') return true
  const metadata = isObject(body.params) ? body.params.metadata : undefined
  if (isObject(metadata) && metadata.stateToken !== undefined) return false
  return /^bearer\s/i.test(authorization ?? '')
}

export type InboundDeps = {
  store: PomiStore
  replay: ReplayGuard | null
  fetchJson: (url: string) => Promise<unknown>
  passport: typeof checkPassport
  now: () => number
}
const defaultDeps = async (): Promise<InboundDeps> => ({
  store: await pomiStore(),
  replay: replayGuard(),
  fetchJson: fetchPublicJson,
  passport: checkPassport,
  now: Date.now,
})

class Fault extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly reason?: string,
    readonly http = 200,
  ) {
    super(message)
  }
}
const invalid = (detail: string) => new Fault(-32602, `Invalid params: ${detail}`)
const denied = (reason: string) => new Fault(-32000, 'Authentication failed', reason, 401)
/** One answer for unknown, private, blocked and unregistered, so none can be told apart. */
const notAccepted = () => new Fault(-32000, 'Not accepted', 'NOT_ACCEPTED', 403)
const busy = () => new Fault(-32000, 'Too many open requests', undefined, 429)

type Caller = { cardUrl: string; name: string; passport: 'not_checked' | 'verified' }

async function authenticate(authorization: string | null, targetUrl: string, deps: InboundDeps): Promise<Caller> {
  const { replay } = deps
  if (!replay) throw new Fault(-32000, 'Signed A2A is not available on this deployment', 'UNAVAILABLE', 503)

  const token = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? '')?.[1]
  const issuer = token && token.length <= 4_096 ? parseCompactJws(token)?.payload?.iss : undefined
  if (typeof issuer !== 'string' || !URL.canParse(issuer) || new URL(issuer).href !== issuer || issuer.includes('#')) {
    throw denied('UNSIGNED')
  }
  const reasons = { unsigned: 'UNSIGNED', not_for_here: 'UNSIGNED', not_now: 'NOT_NOW', wrong_key: 'WRONG_KEY', used: 'USED' }
  const check = {
    authorization: authorization ?? undefined,
    targetUrl,
    expectedIssuer: issuer,
    nowMs: deps.now(),
  }
  // With no keys, `wrong_key` means every claim passed. Anything else is
  // refused before a stranger's URL is fetched.
  const claims = await verifyInboundRequestToken({ ...check, keys: new Map() })
  if (!claims.ok && claims.code !== 'wrong_key') throw denied(reasons[claims.code])

  let card: Awaited<ReturnType<typeof verifySignedAgentCard>>
  try {
    card = await verifySignedAgentCard({
      card: await deps.fetchJson(issuer),
      cardUrl: issuer,
      resolveJwks: async (jku) => (await deps.fetchJson(jku)) as { keys: unknown[] },
    })
  } catch {
    throw denied('NO_CARD')
  }
  if (!card.ok) throw denied('NO_CARD')
  const verified = await verifyInboundRequestToken({
    ...check,
    keys: card.keys,
    consumeJti: (key, expiresAtMs) => replay('a2a', key, expiresAtMs),
  })
  if (!verified.ok) throw denied(reasons[verified.code])

  const passport = await deps.passport({ registrations: card.registrations, cardUrl: card.cardUrl })
  if (passport === 'rejected') throw notAccepted()
  return { cardUrl: card.cardUrl, name: acceptText(card.name)?.slice(0, 120) ?? '', passport }
}

/** What the sender may know: open threads are all `submitted`. */
function present(t: Thread, version: Version) {
  const state = t.state === 'answered' ? 'completed' : t.state === 'rejected' || t.state === 'canceled' ? t.state : 'submitted'
  const reply = t.state === 'answered' ? t.turns.findLast((turn) => turn.role === 'assistant') : undefined
  return {
    ...(version === '0.3' && { kind: 'task' }),
    id: t.id,
    contextId: t.contextId,
    status: {
      state: version === '1.0' ? `TASK_STATE_${state.toUpperCase()}` : state,
      // `updatedAt` also moves when the owner starts a run, so it stays private.
      timestamp: new Date(state === 'submitted' ? t.createdAt : t.updatedAt).toISOString(),
    },
    ...(reply && {
      artifacts: [
        { artifactId: `${t.id}-reply`, parts: [{ ...(version === '0.3' && { kind: 'text' }), text: reply.text }] },
      ],
    }),
  }
}

function identifier(raw: unknown, name: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 256) {
    throw invalid(`${name} must be a non-empty string of at most 256 characters`)
  }
  return raw
}

function parseMessage(params: Record<string, unknown>) {
  const config = isObject(params.configuration) ? params.configuration : {}
  if ([params, config].some((o) => o.pushNotificationConfig != null || o.taskPushNotificationConfig != null)) {
    throw new Fault(-32003, 'Push notifications are not supported', 'PUSH_NOTIFICATION_NOT_SUPPORTED')
  }
  const message = params.message
  if (!isObject(message)) throw invalid('message is required')
  if (message.role !== 'user' && message.role !== 'ROLE_USER') throw invalid('message.role must be "user"')
  if (!Array.isArray(message.parts) || message.parts.length === 0) throw invalid('message.parts must be a non-empty array')
  const texts = message.parts.map((part: unknown) => {
    if (!isObject(part) || typeof part.text !== 'string') {
      throw new Fault(-32005, 'Only text parts are supported', 'CONTENT_TYPE_NOT_SUPPORTED')
    }
    return part.text
  })
  const text = acceptText(texts.join('\n'))
  if (!text) throw invalid('text must be 1 to 4000 visible characters')
  const optional = (key: 'taskId' | 'contextId') =>
    message[key] === undefined || message[key] === '' ? null : identifier(message[key], `message.${key}`)
  return { requestId: identifier(message.messageId, 'message.messageId'), text, taskId: optional('taskId'), contextId: optional('contextId') }
}

const notFound = () => new Fault(-32001, 'Task not found', 'TASK_NOT_FOUND')

async function ownTask(id: string, caller: Caller, inbox: Inbox, store: PomiStore): Promise<Thread> {
  const thread = await store.get(id)
  if (!thread || thread.channel !== 'a2a' || thread.caller !== caller.cardUrl || thread.slug !== inbox.slug) throw notFound()
  return thread
}

async function send(params: Record<string, unknown>, caller: Caller, inbox: Inbox, deps: InboundDeps): Promise<Thread> {
  const { store } = deps
  const { requestId, text, taskId, contextId } = parseMessage(params)
  if (taskId) {
    const thread = await ownTask(taskId, caller, inbox, store)
    if (contextId && contextId !== thread.contextId) throw invalid('contextId does not match the task')
    const step = await store.update(thread.id, (t) => appendUserTurn(t, { requestId, text }, deps.now()))
    if (!step) throw notFound()
    if (step.ok) return step.thread
    if (step.code === 'conflict') throw invalid('messageId was already used with different text')
    throw new Fault(-32004, 'This task accepts no more messages', 'UNSUPPORTED_OPERATION')
  }

  const key = { channel: 'a2a' as const, slug: inbox.slug, caller: caller.cardUrl, requestId }
  let thread = await store.findStarted(key)
  if (!thread) {
    if ((await store.openCount(inbox.slug)) >= MAX_OPEN_PER_INBOX) throw busy()
    if ((await store.openCount(inbox.slug, caller.cardUrl)) >= MAX_OPEN_PER_CALLER) throw busy()
    const { agentName } = await agentOf(inbox, store)
    const created = await store.create(
      openThread(
        {
          ...key,
          id: `task_${randomBytes(16).toString('hex')}`,
          userId: inbox.userId,
          agentId: inbox.agentId,
          agentName,
          callerName: caller.name,
          contextId: contextId ?? `ctx_${randomBytes(16).toString('hex')}`,
          passport: caller.passport,
          text,
        },
        deps.now(),
      ),
    )
    thread = created.thread
  }
  if (thread.turns[0].text !== text) throw invalid('messageId was already used with different text')
  return thread
}

/** Name and description of the inbox's agent. Both are already public on its card. */
export async function agentOf(inbox: Inbox, store: PomiStore): Promise<{ agentName: string; description: string | null }> {
  const found = await store.agentOf(inbox)
  if (!found) throw notAccepted()
  return found
}

export type InboundRequest = {
  text: string
  authorization: string | null
  a2aVersion: string | null
  /** The public URL this was sent to; the token must name exactly it. */
  targetUrl: string
  /** From the path. On the shared URL it comes from `params.tenant`, then `defaultSlug`. */
  slug?: string
  defaultSlug?: string | null
}

export async function handleSignedA2A(input: InboundRequest, overrides: Partial<InboundDeps> = {}): Promise<Response> {
  let id: string | number | null = null
  try {
    if (Buffer.byteLength(input.text) > MAX_BODY_BYTES) throw new Fault(-32000, 'Payload exceeds 32 KB', undefined, 413)
    let body: unknown
    try {
      body = JSON.parse(input.text)
    } catch {
      throw new Fault(-32700, 'Parse error')
    }
    if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') throw new Fault(-32600, 'Invalid Request')
    if (typeof body.id !== 'string' && typeof body.id !== 'number') throw new Fault(-32600, 'Invalid Request: id is required')
    id = body.id
    const method = methodOf(body.method)
    if (!method) throw new Fault(-32601, 'Method not found')
    if (input.a2aVersion && input.a2aVersion !== '1.0' && input.a2aVersion !== '0.3') {
      throw new Fault(-32009, 'Unsupported A2A-Version', 'VERSION_NOT_SUPPORTED')
    }
    if (!isObject(body.params)) throw invalid('params must be an object')
    const { params } = body

    const deps = { ...(await defaultDeps()), ...overrides }
    const caller = await authenticate(input.authorization, input.targetUrl, deps)
    const slug = input.slug ?? (typeof params.tenant === 'string' && params.tenant ? params.tenant : input.defaultSlug)
    const inbox = slug ? await deps.store.inbox(slug) : null
    if (!inbox?.reachable || (await deps.store.isBlocked(inbox.slug, caller.cardUrl))) throw notAccepted()

    let result: unknown
    if (method.op === 'send') {
      const task = present(await send(params, caller, inbox, deps), method.version)
      result = method.version === '1.0' ? { task } : task
    } else {
      const thread = await ownTask(identifier(params.id, 'id'), caller, inbox, deps.store)
      if (method.op === 'get') result = present(thread, method.version)
      else {
        const step = await deps.store.update(thread.id, (t) => cancel(t, deps.now()))
        if (!step) throw notFound()
        if (!step.ok) throw new Fault(-32002, 'Task cannot be canceled', 'TASK_NOT_CANCELABLE')
        result = present(step.thread, method.version)
      }
    }
    return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    let fault = error
    if (!(fault instanceof Fault)) {
      console.error('[pomi] inbound A2A failed:', describeError(error)) // detail stays server-side
      fault = new Fault(-32603, 'Internal error', undefined, 503)
    }
    const { code, message, reason, http } = fault as Fault
    return Response.json(
      { jsonrpc: '2.0', id, error: { code, message, ...(reason && { data: { reason } }) } },
      { status: http, headers: { 'Cache-Control': 'no-store', ...(http === 429 && { 'Retry-After': '60' }) } },
    )
  }
}
