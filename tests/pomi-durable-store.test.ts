/**
 * The Pomi surface with no Postgres: PomiStoreDO's own statements on SQLite,
 * and the owner acting through POMI_OWNER_TOKEN. Any database use fails.
 */
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ user: null as string | null }))
vi.mock('@/lib/db', () => {
  const refuse = () => { throw new Error('Postgres was used') }
  return { pool: { query: refuse }, db: { select: refuse, insert: refuse, update: refuse } }
})
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))
vi.mock('@/lib/get-session', () => ({ getSession: async () => (mocks.user ? { user: { id: mocks.user } } : null) }))

import { GET as poppyJsonRoute } from '@/app/.well-known/poppy.json/route'
import { GET as cardRoute } from '@/app/api/a2a/agents/[slug]/card.json/route'
import { POST as sendRoute } from '@/app/api/a2a/agents/[slug]/route'
import { POST as holdRoute } from '@/app/api/a2a/holds/[id]/route'
import { GET as holdsRoute } from '@/app/api/a2a/holds/route'
import { POST as inboxRoute } from '@/app/api/a2a/inbox/route'
import { pomiStoreObject, type SqlStorage } from '@/lib/pomi/durable-object'
import { durablePomiStore, type DurablePomiNamespace, type DurablePomiStub } from '@/lib/pomi/durable-store'
import { durableReplayGuard } from '@/lib/pomi/replay'
import { appendUserTurn, approveReply, openThread, reject } from '@/lib/pomi/thread'
import { buildJwksDocument, createPomiInboundClient, mintInboundRequestToken, signAgentCard } from '@/lib/pomi/vendor/inbound'
import { generateEs256KeyPair } from '@/lib/pomi/vendor/jws'

const ORIGIN = 'https://handsel.example'
const CARD_URL = 'https://caller.example/card.json'
const TOKEN = 'test-operator-token'
const SLUG = 'handsel_front'
const globals = globalThis as unknown as Record<symbol, unknown>
const CONTEXT = Symbol.for('__cloudflare-context__')
const caller = generateEs256KeyPair()

const StoreObject = pomiStoreObject(class {
  constructor(..._: unknown[]) {}
})

/** A namespace whose stubs copy values and answer later, as RPC does. */
function namespace(database = new DatabaseSync(':memory:')): DurablePomiNamespace {
  const sql: SqlStorage = {
    exec(text, ...bindings) {
      const rows = database.prepare(text).all(...bindings).map((r) => ({ ...r })) // runs now, as Cloudflare's does
      return { toArray: () => rows }
    },
  }
  const object = new StoreObject({ storage: { sql } }, {}) as unknown as Record<string, (...args: unknown[]) => unknown>
  const stub = new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => structuredClone(object[method](...structuredClone(args))) })
  return { idFromName: (name) => name, get: () => stub as DurablePomiStub }
}
const bind = (env: Record<string, unknown>) => void (globals[CONTEXT] = { env })
const stubOf = (ns: DurablePomiNamespace) => ns.get(ns.idFromName('pomi'))

beforeEach(() => {
  mocks.user = null
  bind({ POMI_STORE: namespace() })
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('PUBLIC_ORIGIN', ORIGIN)
  vi.stubEnv('POMI_OWNER_TOKEN', TOKEN)
  vi.stubEnv('POMI_ERC8004_REGISTRY', '')
  vi.stubEnv('POMI_ERC8004_RPC_URL', '')
  vi.stubEnv('POMI_INBOX_SLUG', SLUG)
  vi.stubEnv('POPPY_ALLOWED_OPERATORS', 'https://operator.example/client.json')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const documents: Record<string, unknown> = {
    [CARD_URL]: signAgentCard(
      { name: 'Caller', description: 'Test', version: '1.0.0', url: 'https://caller.example/a2a' },
      { privateKey: caller.privateKey, kid: caller.kid, jku: 'https://caller.example/jwks.json' },
    ),
    'https://caller.example/jwks.json': buildJwksDocument([caller.publishedJwk]),
  }
  vi.stubGlobal('fetch', async (url: string) => (url in documents ? Response.json(documents[url]) : new Response(null, { status: 404 })))
})
afterEach(() => {
  delete globals[CONTEXT]
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** No Origin header: the token alone authorises, as from curl. */
const request = (path: string, body?: unknown, authorization: string | null = `Bearer ${TOKEN}`, extra = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(authorization !== null && { authorization }), ...extra },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
const read = async (response: Response) => ({ status: response.status, body: await response.json() })
const setInbox = async (body: object = {}, authorization?: string | null, extra?: object) =>
  read(await inboxRoute(request('/api/a2a/inbox', { agentId: 'front', slug: SLUG, name: 'Front desk', reachable: true, ...body }, authorization, extra)))
const act = async (id: string, body: object, authorization?: string | null) =>
  read(await holdRoute(request(`/api/a2a/holds/${id}`, body, authorization), { params: Promise.resolve({ id }) }))
const holds = async (authorization?: string | null) => read(await holdsRoute(request('/api/a2a/holds', undefined, authorization)))

const target = `${ORIGIN}/api/a2a/agents/${SLUG}`
const params = { params: Promise.resolve({ slug: SLUG }) }
const client = createPomiInboundClient({
  cardUrl: CARD_URL,
  privateKey: caller.privateKey,
  kid: caller.kid,
  version: '1.0',
  fetchFn: async (url, init) => sendRoute(new Request(String(url), init), params),
})
const send = async (text = 'Hello', messageId = 'm1') => (await client.sendMessage({ targetUrl: target, text, messageId })).body.result!.task!.id!

describe('without Postgres', () => {
  it('creates an inbox, holds a message and releases the reply the operator wrote', async () => {
    expect(await setInbox()).toMatchObject({ status: 200, body: { slug: SLUG, agentId: 'front', reachable: true, cardUrl: `${target}/card.json` } })
    const card = await read(await cardRoute(new Request(ORIGIN), params))
    expect(card).toMatchObject({ status: 200, body: { name: 'Front desk', skills: [{ id: 'owner-text-reply' }] } })
    expect((await poppyJsonRoute()).status).toBe(200)

    const id = await send()
    expect((await holds()).body).toMatchObject({ skill: null, inboxes: [{ slug: SLUG }], threads: [{ id, state: 'held', revision: 1, agentName: 'Front desk' }] })

    // `run` needs the agent's row and key. It fails clearly and changes nothing.
    expect(await act(id, { action: 'run', revision: 1 })).toEqual({ status: 501, body: { error: 'run_unavailable' } })
    expect((await holds()).body.threads[0]).toMatchObject({ state: 'held', run: null, runError: null })
    expect((await client.getTask({ targetUrl: target, taskId: id })).body.result!.status.state).toBe('TASK_STATE_SUBMITTED')

    expect((await act(id, { action: 'reply', revision: 1 })).body.error).toBe('no_text')
    expect((await act(id, { action: 'reply', revision: 1, text: 'From the owner' })).status).toBe(200)
    const done = (await client.getTask({ targetUrl: target, taskId: id })).body.result!
    expect(done.status.state).toBe('TASK_STATE_COMPLETED')
    expect(done.artifacts![0].parts[0].text).toBe('From the owner')
  })

  it('rejects and blocks', async () => {
    await setInbox()
    expect((await act(await send(), { action: 'reject' })).body.thread.state).toBe('rejected')
    expect((await act(await send('Again', 'm2'), { action: 'block' })).status).toBe(200)
    expect((await client.sendMessage({ targetUrl: target, text: 'Third' })).status).toBe(403)
  })

  it('keeps a slug for one agent, and updates only what is given', async () => {
    await setInbox({ description: 'Answers' })
    expect((await setInbox({ slug: undefined, name: undefined, reachable: false })).body).toMatchObject({
      slug: SLUG, agentName: 'Front desk', description: 'Answers', reachable: false,
    })
    expect(await setInbox({ slug: 'handsel_other' })).toEqual({ status: 409, body: { error: 'slug_conflict' } })
    expect((await setInbox({ agentId: 'second' })).status).toBe(409)
    expect((await setInbox({ agentId: 'second', slug: undefined })).body.slug).toMatch(/^handsel_[0-9a-f]{12}$/)
    for (const bad of [{ slug: 'A/b' }, { slug: 5 }, { slug: null }, { agentId: '' }, { name: '' }, { description: 5 }]) {
      expect((await setInbox(bad)).status, JSON.stringify(bad)).toBe(400)
    }
  })

  it('answers 503 with neither Postgres nor the binding', async () => {
    await setInbox()
    const id = await send()
    for (const drop of [() => bind({}), () => void delete globals[CONTEXT]]) {
      drop()
      const refused = { status: 503, body: { error: 'storage_unavailable' } }
      expect(await setInbox()).toEqual(refused)
      expect(await holds()).toEqual(refused)
      expect(await act(id, { action: 'reply', revision: 1, text: 'x' })).toEqual(refused)
      expect((await client.sendMessage({ targetUrl: target, text: 'x' })).status).toBe(503)
      expect((await cardRoute(new Request(ORIGIN), params)).status).toBe(503)
      expect((await poppyJsonRoute()).status).toBe(404)
    }
  })
})

describe('operator token', () => {
  it('is refused when missing, wrong or not configured', async () => {
    await setInbox()
    const id = await send()
    const attempt = async (authorization: string | null) => [
      (await setInbox({}, authorization, { origin: ORIGIN })).status,
      (await holds(authorization)).status,
      // Without a token this is a session write from no known page.
      (await act(id, { action: 'reply', revision: 1, text: 'x' }, authorization)).status,
    ]
    expect(await attempt(null)).toEqual([401, 401, 403])
    for (const wrong of ['Bearer', 'Bearer ', 'Bearer nope', `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`]) {
      expect(await attempt(wrong), wrong).toEqual([401, 401, 401])
    }
    for (const unset of ['', '  ']) {
      vi.stubEnv('POMI_OWNER_TOKEN', unset)
      for (const sent of ['Bearer', 'Bearer ', `Bearer ${TOKEN}`, 'Bearer undefined']) expect(await attempt(sent), sent).toEqual([401, 401, 401])
    }
    vi.stubEnv('POMI_OWNER_TOKEN', TOKEN)
    expect((await holds()).body.threads[0].state).toBe('held')
  })

  it('is not replaced by a session: a wrong token fails, and a session cannot create an unverified agent', async () => {
    mocks.user = 'someone'
    expect((await holds('Bearer nope')).status).toBe(401)
    expect((await holds(null)).body).toMatchObject({ inboxes: [], threads: [] })
    expect((await setInbox({}, null, { origin: ORIGIN })).status).toBe(404)
  })
})

describe('durable store', () => {
  const thread = (requestId = 'r1') =>
    openThread(
      {
        id: `task_${requestId}`, channel: 'a2a', slug: SLUG, userId: 'u', agentId: 'front', agentName: 'F', caller: CARD_URL,
        callerName: 'C', contextId: 'c', passport: 'not_checked', requestId, text: 'Hi',
      },
      1,
    )

  it('applies exactly one of two concurrent approvals', async () => {
    const stub = stubOf(namespace())
    const [a, b] = [durablePomiStore(stub), durablePomiStore(stub)]
    const { id } = (await a.create(thread())).thread
    const reads = vi.fn()
    const approve = (text: string) => (t: Parameters<typeof approveReply>[0]) => (reads(), approveReply(t, { revision: 1, text }, 2))
    const results = await Promise.all([a.update(id, approve('A')), b.update(id, approve('B'))])
    expect(results.map((r) => r!.ok).sort()).toEqual([false, true])
    expect(reads).toHaveBeenCalledTimes(3) // both read version 0; the loser retried
    expect((await a.get(id))!.turns).toHaveLength(2)
  })

  it('refuses a swap from an old version', async () => {
    const stub = stubOf(namespace())
    await durablePomiStore(stub).create(thread())
    const swap = { id: 'task_r1', version: 0, state: 'held', doc: '{"n":1}', at: 2 }
    expect(await stub.swapThread(swap)).toBe(true)
    expect(await stub.swapThread({ ...swap, doc: '{"n":2}' })).toBe(false)
    expect(await stub.thread('task_r1')).toEqual({ doc: '{"n":1}', version: 1 })
    expect(await durablePomiStore(stub).update('missing', (t) => reject(t, 1))).toBeNull()
  })

  it('creates one thread per request and counts the open ones', async () => {
    const store = durablePomiStore(stubOf(namespace()))
    const made = await Promise.all([store.create(thread()), store.create({ ...thread(), id: 'task_other' })])
    expect(made.map((m) => m.created)).toEqual([true, false])
    expect(made[1].thread.id).toBe(made[0].thread.id)
    await store.create(thread('r2'))
    await store.update('task_r2', (t) => reject(t, 5))
    expect([await store.openCount(SLUG), await store.openCount(SLUG, CARD_URL), await store.openCount(SLUG, 'x')]).toEqual([1, 1, 0])
    expect((await store.listFor('u')).map((t) => t.id)).toEqual(['task_r2', 'task_r1'])
  })

  it('stops taking messages before a thread outgrows a SQLite value, and still lets the owner close it', async () => {
    const store = durablePomiStore(stubOf(namespace()))
    const full = thread()
    full.turns[0].text = 'x'.repeat(1_899_990)
    await store.create(full)
    expect(await store.update(full.id, (t) => appendUserTurn(t, { requestId: 'r9', text: 'more' }, 2))).toEqual({ ok: false, code: 'full' })
    expect((await store.update(full.id, (t) => reject(t, 3)))!.ok).toBe(true)
  })

  it('survives a restart of the object', async () => {
    const database = new DatabaseSync(':memory:')
    await durablePomiStore(stubOf(namespace(database))).create(thread())
    expect((await durablePomiStore(stubOf(namespace(database))).get('task_r1'))!.state).toBe('held')
  })

  it('lets one of many simultaneous uses of a token through', async () => {
    const stub = stubOf(namespace())
    let now = 1_000_000
    const guard = durableReplayGuard(stub, () => now)
    const uses = await Promise.all(Array.from({ length: 20 }, () => guard('a2a', 'k', now + 1_000)))
    expect(uses.filter(Boolean)).toHaveLength(1)
    expect(await guard('poppy', 'k', now + 1_000)).toBe(true)
    now += 61_001
    expect(await guard('a2a', 'k', now)).toBe(true)
  })

  it('refuses a replayed request end to end', async () => {
    await setInbox()
    const authorization = `Bearer ${mintInboundRequestToken({ cardUrl: CARD_URL, targetUrl: target, privateKey: caller.privateKey, kid: caller.kid })}`
    const body = { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'user', parts: [{ text: 'Hi' }] } } }
    const statuses = await Promise.all([1, 2, 3].map(async () => (await sendRoute(request(`/api/a2a/agents/${SLUG}`, body, authorization), params)).status))
    expect(statuses.sort()).toEqual([200, 401, 401])
  })
})
