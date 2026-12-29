/**
 * Poppy 1.0 merchant (spec/poppy-1.0.md). Every message is held for the owner;
 * this file can only store a message and report what the owner released.
 */
import { randomBytes } from 'node:crypto'
import { describeError } from '@/lib/db/describe-error'
import { absoluteUrl } from '@/lib/origin'
import { allowedOperators, defaultInboxSlug, POPPY_ENDPOINT_PATH, publicHttpsOrigin } from './config'
import { agentOf, MAX_BODY_BYTES } from './inbound'
import { replayGuard, type ReplayGuard } from './replay'
import { fetchPublicJson, readBounded } from './safe-fetch'
import { pomiStore } from './storage'
import type { Inbox, PomiStore } from './store-types'
import { acceptText, appendUserTurn, isOpen, openThread, type Thread } from './thread'
import {
  buildPoppyDiscovery,
  createOperatorJwksResolver,
  verifyPoppyRequest,
  type OperatorKeyResolver,
  type PoppyDiscoveryDocument,
  type PoppyErrorCode,
  type PoppyEvent,
  type PoppyEventsResponse,
} from './vendor/poppy'

const MAX_WAIT_SECONDS = 25
const POLL_INTERVAL_MS = 2_000
const PAGE_SIZE = 50
const MAX_OPEN_PER_INBOX = 200
const MAX_OPEN_PER_SUBJECT = 10

export type PoppyRoute = { kind: 'start' } | { kind: 'message'; id: string } | { kind: 'events'; id: string }
export type PoppyDeps = {
  store: PomiStore
  replay: ReplayGuard | null
  resolveOperatorKey: OperatorKeyResolver
  now: () => number
  sleep: (ms: number) => Promise<void>
}

// Caches parsed public keys only, so sharing it between requests is safe.
let resolver: OperatorKeyResolver | null = null
const operatorKeys: OperatorKeyResolver = (issuer, kid) => {
  resolver ??= createOperatorJwksResolver({
    fetchFn: async (url) => Response.json(await fetchPublicJson(String(url))),
  })
  return resolver(issuer, kid)
}

class PoppyFault extends Error {
  constructor(
    readonly status: number,
    readonly code: PoppyErrorCode | 'unavailable' | 'rate_limited',
  ) {
    super(code)
  }
}

/** The discovery document, or null while any part of the merchant is not ready. */
export async function poppyDiscovery(): Promise<PoppyDiscoveryDocument | null> {
  const merchant = publicHttpsOrigin()
  const slug = defaultInboxSlug()
  if (!merchant || !slug || !replayGuard() || allowedOperators().length === 0) return null
  if (!(await (await pomiStore()).inbox(slug))?.reachable) return null
  return buildPoppyDiscovery({
    organizationName: 'Handsel',
    domain: merchant.host,
    endpoint: absoluteUrl(POPPY_ENDPOINT_PATH),
  })
}

async function parseTurn(request: Request) {
  const raw = await readBounded(request, MAX_BODY_BYTES)
  let body: { id?: unknown; message?: { author?: { type?: unknown }; text?: unknown } } | null = null
  try {
    body = JSON.parse(raw ?? '')
  } catch {
    // Reported below with every other malformed body.
  }
  const text = acceptText(body?.message?.text)
  const id = body?.id
  if (typeof id !== 'string' || !id.trim() || id.length > 256 || !text || body?.message?.author?.type !== 'agent') {
    throw new PoppyFault(400, 'invalid_request')
  }
  return { requestId: id, text }
}

function toEvent(turn: Thread['turns'][number], agentName: string): PoppyEvent {
  const id = `ev_${turn.seq}`
  if (turn.role === 'closed') return { id, type: 'state', handoff: 'none', closed: true }
  if (turn.role === 'user') {
    return { id, type: 'message', message: { id: turn.requestId, role: 'user', author: { type: 'agent' }, text: turn.text } }
  }
  return {
    id,
    type: 'message',
    message: {
      role: 'assistant',
      author: turn.human ? { type: 'human', name: `${agentName} (owner)` } : { type: 'agent', name: agentName },
      text: turn.text,
    },
  }
}

function eventsAfter(t: Thread, cursor: string | null): PoppyEventsResponse {
  let from = 0
  if (cursor !== null) {
    const seq = /^ev_([1-9]\d{0,8})$/.exec(cursor)?.[1]
    if (!seq || Number(seq) > t.turns.length) throw new PoppyFault(400, 'invalid_cursor')
    from = Number(seq)
  }
  const page = t.turns.slice(from, from + PAGE_SIZE)
  const human = t.turns.findLast((turn) => turn.role === 'assistant')?.human === true
  return {
    events: page.map((turn) => toEvent(turn, t.agentName)),
    cursor: page.length > 0 ? `ev_${page[page.length - 1].seq}` : cursor,
    has_more: from + page.length < t.turns.length,
    working: isOpen(t),
    responder: human ? 'human' : 'agent',
    handoff: human ? 'connected' : 'none',
    closed: t.state === 'rejected',
  }
}

async function start(request: Request, inbox: Inbox, caller: string, deps: PoppyDeps) {
  const { store } = deps
  const turn = await parseTurn(request)
  const key = { channel: 'poppy' as const, slug: inbox.slug, caller, requestId: turn.requestId }
  let thread = await store.findStarted(key)
  if (!thread) {
    if ((await store.openCount(inbox.slug)) >= MAX_OPEN_PER_INBOX) throw new PoppyFault(429, 'rate_limited')
    if ((await store.openCount(inbox.slug, caller)) >= MAX_OPEN_PER_SUBJECT) throw new PoppyFault(429, 'rate_limited')
    const { agentName } = await agentOf(inbox, store)
    const id = `conv_${randomBytes(16).toString('hex')}`
    const input = { ...key, ...turn, id, contextId: id, userId: inbox.userId, agentId: inbox.agentId, agentName, callerName: '', passport: null }
    thread = (await store.create(openThread(input, deps.now()))).thread
  }
  if (thread.turns[0].text !== turn.text) throw new PoppyFault(409, 'request_id_conflict')
  return { conversation_id: thread.id }
}

async function events(request: Request, thread: Thread, deps: PoppyDeps) {
  const query = new URL(request.url).searchParams
  const cursor = query.get('cursor')
  const wait = Number(query.get('wait') ?? 0)
  if (!Number.isFinite(wait) || wait < 0) throw new PoppyFault(400, 'invalid_request')
  const deadline = deps.now() + Math.min(wait, MAX_WAIT_SECONDS) * 1_000
  let page = eventsAfter(thread, cursor)
  while (page.events.length === 0 && !page.closed && deps.now() < deadline && !request.signal.aborted) {
    await deps.sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - deps.now())))
    const latest = await deps.store.get(thread.id)
    if (!latest) throw new PoppyFault(404, 'conversation_not_found')
    page = eventsAfter(latest, cursor)
  }
  return page
}

export async function handlePoppy(request: Request, route: PoppyRoute, overrides: Partial<PoppyDeps> = {}): Promise<Response> {
  try {
    const deps: PoppyDeps = {
      store: await pomiStore(),
      replay: replayGuard(),
      resolveOperatorKey: operatorKeys,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...overrides,
    }
    const merchant = publicHttpsOrigin()
    const slug = defaultInboxSlug()
    const operators = allowedOperators()
    const { replay } = deps
    if (!merchant || !slug || !replay || operators.length === 0) throw new PoppyFault(503, 'unavailable')

    const auth = await verifyPoppyRequest({
      headers: Object.fromEntries(request.headers),
      method: route.kind === 'events' ? 'GET' : 'POST',
      // The public URL, not `request.url`, which a proxy may have rewritten.
      url: absoluteUrl(new URL(request.url).pathname),
      expectedAudience: merchant.origin,
      allowedIssuers: operators,
      resolveOperatorKey: deps.resolveOperatorKey,
      consumeJti: (key, expiresAtMs) => replay('poppy', key, expiresAtMs),
      nowMs: deps.now(),
    })
    if (!auth.ok) {
      throw auth.code === 'version_unsupported'
        ? new PoppyFault(400, 'version_unsupported')
        : new PoppyFault(401, 'invalid_session')
    }

    const inbox = await deps.store.inbox(slug)
    if (!inbox?.reachable) throw new PoppyFault(503, 'unavailable')
    const caller = JSON.stringify([auth.session.issuer, auth.session.subject])
    const blocked = await deps.store.isBlocked(slug, caller)

    let result: unknown
    if (route.kind === 'start') {
      if (blocked) throw new PoppyFault(409, 'conversation_closed')
      result = await start(request, inbox, caller, deps)
    } else {
      const thread = await deps.store.get(route.id)
      if (!thread || thread.channel !== 'poppy' || thread.slug !== slug || thread.caller !== caller) {
        throw new PoppyFault(404, 'conversation_not_found')
      }
      if (route.kind === 'events') result = await events(request, thread, deps)
      else {
        if (blocked) throw new PoppyFault(409, 'conversation_closed')
        const turn = await parseTurn(request)
        const step = await deps.store.update(thread.id, (t) => appendUserTurn(t, turn, deps.now()))
        if (!step) throw new PoppyFault(404, 'conversation_not_found')
        if (!step.ok) throw new PoppyFault(409, step.code === 'conflict' ? 'request_id_conflict' : 'conversation_closed')
        result = { conversation_id: thread.id }
      }
    }
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    let fault = error
    if (!(fault instanceof PoppyFault)) {
      console.error('[pomi] Poppy request failed:', describeError(error))
      fault = new PoppyFault(503, 'unavailable')
    }
    const { status, code } = fault as PoppyFault
    return Response.json(
      { error: code },
      { status, headers: { 'Cache-Control': 'no-store', ...((status === 429 || status === 503) && { 'Retry-After': '60' }) } },
    )
  }
}
