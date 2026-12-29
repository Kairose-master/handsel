/**
 * Interop: the upstream Pomi reference operator (lib/pomi/vendor/poppy.ts,
 * createPoppyOperator) against Handsel's route handlers, with Handsel hosting
 * the operator's documents itself. Storage is PomiStoreDO on SQLite, there is
 * no Postgres and no model key, and every URL resolves to a handler here:
 * nothing reaches the network, pomi.to included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => {
  const refuse = () => { throw new Error('Postgres was used') }
  return { pool: { query: refuse }, db: { select: refuse, insert: refuse, update: refuse } }
})
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))

import { GET as discoveryRoute } from '@/app/.well-known/poppy.json/route'
import { POST as holdRoute } from '@/app/api/a2a/holds/[id]/route'
import { GET as holdsRoute } from '@/app/api/a2a/holds/route'
import { POST as inboxRoute } from '@/app/api/a2a/inbox/route'
import { GET as clientRoute } from '@/app/api/a2a/poppy/client.json/route'
import { GET as eventsRoute } from '@/app/api/a2a/poppy/conversations/[id]/events/route'
import { POST as messagesRoute } from '@/app/api/a2a/poppy/conversations/[id]/messages/route'
import { POST as startRoute } from '@/app/api/a2a/poppy/conversations/route'
import { GET as keysRoute } from '@/app/api/a2a/poppy/keys.json/route'
import { allowedOperators } from '@/lib/pomi/config'
import { keyPairOf } from '@/lib/pomi/test-operator'
import { testOperatorClient } from '@/lib/pomi/test-operator-client'
import type { Thread } from '@/lib/pomi/thread'
import { generateEs256KeyPair, importPrivateEcJwk, type PrivateEcJwk } from '@/lib/pomi/vendor/jws'
import { createOperatorJwksResolver, createPoppyOperator } from '@/lib/pomi/vendor/poppy'
import { generateEd25519KeyPair, hashCanonical } from '@/lib/trust/envelope'
import { verifyReceipt } from '@/lib/trust/receipts'
import { durableNamespace } from './helpers/pomi-durable'

const TOKEN = 'test-operator-token'
const SLUG = 'handsel_front'
const CONTEXT = Symbol.for('__cloudflare-context__')
const globals = globalThis as unknown as Record<symbol, unknown>
const receiptKey = generateEd25519KeyPair()

// The merchant caches operator keys by client_id, so each test is a host of its own.
let n = 0
let origin: string
let key: PrivateEcJwk
let operator: ReturnType<typeof createPoppyOperator>
let fetched: string[]

/** What the public host would answer. */
async function host(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  fetched.push(url.href)
  if (url.origin !== origin) throw new Error(`Unexpected host ${url.origin}`)
  const request = new Request(url, init)
  if (url.pathname === '/.well-known/poppy.json') return discoveryRoute()
  if (url.pathname === '/api/a2a/poppy/client.json') return clientRoute()
  if (url.pathname === '/api/a2a/poppy/keys.json') return keysRoute()
  const [, id, kind] = /^\/api\/a2a\/poppy\/conversations(?:\/([^/]+)\/(messages|events))?$/.exec(url.pathname) ?? []
  const params = { params: Promise.resolve({ id }) }
  return kind === 'messages' ? messagesRoute(request, params) : kind === 'events' ? eventsRoute(request, params) : startRoute(request)
}

const owner = (path: string, body?: unknown) =>
  new Request(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
const act = async (id: string, body: object) => (await holdRoute(owner(`/api/a2a/holds/${id}`, body), { params: Promise.resolve({ id }) })).status
const holds = async (): Promise<Thread[]> => (await (await holdsRoute(owner('/api/a2a/holds'))).json()).threads
const caller = (signer = operator) => testOperatorClient({ base: origin, operator: signer, fetchFn: host })

beforeEach(async () => {
  origin = `https://preview-${++n}.example`
  key = generateEs256KeyPair().privateJwk
  operator = createPoppyOperator({ origin, keyPair: keyPairOf(importPrivateEcJwk(key)) })
  fetched = []
  globals[CONTEXT] = { env: { POMI_STORE: durableNamespace() } }
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('PUBLIC_ORIGIN', origin)
  vi.stubEnv('POMI_OWNER_TOKEN', TOKEN)
  vi.stubEnv('POMI_INBOX_SLUG', SLUG)
  vi.stubEnv('POPPY_TEST_OPERATOR_PRIVATE_JWK', JSON.stringify(key))
  vi.stubEnv('POPPY_ALLOWED_OPERATORS', `${origin}/api/a2a/poppy/client.json`)
  vi.stubEnv('HANDSEL_RECEIPT_SIGNING_KEY', receiptKey.privateKeyPem)
  vi.stubGlobal('fetch', host)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await inboxRoute(owner('/api/a2a/inbox', { agentId: 'front', slug: SLUG, name: 'Front desk', reachable: true }))
})
afterEach(() => {
  delete globals[CONTEXT]
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('interop with the upstream Poppy operator', () => {
  it('publishes the operator documents upstream expects, without the private key', async () => {
    const [client, keys] = [await (await clientRoute()).json(), await (await keysRoute()).json()]
    expect(client).toEqual({ ...operator.clientDocument, client_name: 'Handsel test operator' })
    expect(keys).toEqual(operator.jwks)
    expect(JSON.stringify([client, keys])).not.toContain(key.d)
    const { kid } = operator.jwks.keys[0]
    expect(await createOperatorJwksResolver({ fetchFn: host })(operator.clientId, kid)).not.toBeNull()
  })

  it('answers 404 while the key is unset, and 503 without details when it is malformed', async () => {
    vi.stubEnv('POPPY_TEST_OPERATOR_PRIVATE_JWK', '')
    expect([(await clientRoute()).status, (await keysRoute()).status]).toEqual([404, 404])
    vi.stubEnv('POPPY_TEST_OPERATOR_PRIVATE_JWK', `{"d":"${key.d}"}`)
    const broken = await clientRoute()
    expect(broken.status).toBe(503)
    expect(await broken.text()).not.toContain(key.d)
  })

  it('discovers the merchant', async () => {
    expect(await caller().discover()).toMatchObject({
      status: 200,
      body: { protocol_version: '1.0', agent: { protocols: [{ type: 'poppy', endpoint: `${origin}/api/a2a/poppy/conversations` }] } },
    })
  })

  it('holds an inbound message, and tells the sender only that work is pending', async () => {
    const started = await caller().start('Can you take a job?', 'r1')
    expect(started.status).toBe(200)
    const id = started.body.conversation_id
    expect(await holds()).toMatchObject([{ id, channel: 'poppy', state: 'held', draft: null, turns: [{ text: 'Can you take a job?' }] }])
    expect((await caller().events(id)).body).toMatchObject({ events: [{ id: 'ev_1', message: { role: 'user' } }], working: true, closed: false })
    // The keys came from this deployment's own documents.
    expect(fetched).toContain(operator.clientId)
    expect(fetched).toContain(operator.jwksUri)
    expect(fetched.some((url) => url.includes('pomi.to'))).toBe(false)
  })

  it('runs on approval, and delivers a verifiable receipt only after the second approval', async () => {
    const id = (await caller().start('Record this', 'r1')).body.conversation_id
    expect(await act(id, { action: 'run', revision: 1 })).toBe(200)
    expect((await caller().events(id, 'ev_1')).body).toMatchObject({ events: [], working: true })
    expect(await act(id, { action: 'reply', revision: 1 })).toBe(200)

    const { body } = await caller().events(id, 'ev_1')
    expect(body).toMatchObject({ events: [{ id: 'ev_2', message: { role: 'assistant', author: { type: 'agent' } } }], working: false })
    const [event] = body.events
    const { receipt, status } = JSON.parse(event.type === 'message' ? event.message.text : '')
    expect(status).toBe('recorded')
    const reqHash = hashCanonical({ threadId: id, revision: 1, messages: [{ id: 'r1', text: 'Record this' }] })
    expect(
      verifyReceipt(receipt, { requestId: 'r1', reqHash, nonce: receipt.nonce }, { trustedServerKeys: [receiptKey.publicKeyPem] }),
    ).toMatchObject({ valid: true, correlated: true, signerPinned: true })
  })

  it('takes a follow-up, relays the words the owner wrote, and reports a rejection as closed', async () => {
    const id = (await caller().start('Hello', 'r1')).body.conversation_id
    await act(id, { action: 'reply', revision: 1, text: 'Hi there' })
    expect((await caller().say(id, 'And tomorrow?', 'r2')).status).toBe(200)
    expect((await holds())[0]).toMatchObject({ state: 'held', revision: 2 })
    expect(await act(id, { action: 'reply', revision: 1, text: 'Too early' })).toBe(409)
    await act(id, { action: 'reply', revision: 2, text: 'Tomorrow works' })
    expect((await caller().events(id, 'ev_3')).body).toMatchObject({
      events: [{ message: { text: 'Tomorrow works', author: { type: 'human' } } }], responder: 'human',
    })
    await act(id, { action: 'reject' })
    expect((await caller().events(id, 'ev_4')).body).toMatchObject({ events: [{ type: 'state', closed: true }], closed: true })
    expect((await caller().say(id, 'Still there?', 'r3')).body.error).toBe('conversation_closed')
  })

  it('accepts nobody by default, and no key but the published one', async () => {
    const forged = createPoppyOperator({ origin })
    const url = `${origin}/api/a2a/poppy/conversations`
    const attempt = (signer: typeof operator) =>
      host(url, { method: 'POST', headers: signer.signRequest({ subject: 'u', audience: origin, method: 'POST', url }), body: JSON.stringify({ id: 'r', message: { author: { type: 'agent' }, text: 'x' } }) })
    expect((await attempt(forged)).status).toBe(401)
    // Publishing the operator is not trusting it.
    vi.stubEnv('POPPY_ALLOWED_OPERATORS', undefined)
    expect(allowedOperators()).toEqual([])
    expect((await caller().discover()).status).toBe(404)
    expect((await attempt(operator)).status).toBe(503)
    expect(await holds()).toEqual([])
  })
})
