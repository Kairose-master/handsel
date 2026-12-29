/**
 * Handsel's Pomi A2A / Poppy handlers, driven by the upstream reference client,
 * operator signer and verifiers (vendored in lib/pomi/vendor). The Postgres and
 * D1 statements run for real, on SQLite.
 */
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGIN = 'https://handsel.example'
const OPERATOR = 'https://operator.example'
const CARD_URL = 'https://caller.example/card.json'
const REGISTRY = `eip155:84532:0x${'8'.repeat(40)}`

const mocks = vi.hoisted(() => ({
  pg: null as unknown as import('node:sqlite').DatabaseSync,
  agent: {} as Record<string, unknown>,
  runs: [] as Record<string, unknown>[],
  user: null as string | null,
  tokenURI: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  pool: {
    query: async (sql: string, args: unknown[] = []) => {
      const statement = mocks.pg.prepare(
        sql
          .replace(/= ANY\(\$(\d)\)/g, 'IN (SELECT value FROM json_each($$$1))')
          .replace(/::(int|text)/g, '')
          .replace(/now\(\)/g, 'CURRENT_TIMESTAMP'),
      )
      const bound = Object.fromEntries(
        args.map((a, i) => [`$${i + 1}`, Array.isArray(a) ? JSON.stringify(a) : typeof a === 'boolean' ? Number(a) : a]),
      ) as Record<string, string>
      if (/^\s*SELECT|RETURNING/.test(sql)) {
        const rows = (args.length ? statement.all(bound) : statement.all()).map((r) =>
          typeof r.doc === 'string' ? { ...r, doc: JSON.parse(r.doc) } : { ...r },
        )
        return { rows, rowCount: rows.length }
      }
      const { changes } = args.length ? statement.run(bound) : statement.run()
      return { rows: [], rowCount: Number(changes) }
    },
  },
  db: {
    select: () => ({ from: () => ({ where: async () => [mocks.agent] }) }),
    insert: () => ({ values: async (row: Record<string, unknown>) => void mocks.runs.push({ ...row }) }),
    update: () => ({ set: (patch: object) => ({ where: async () => void Object.assign(mocks.runs.at(-1)!, patch) }) }),
  },
}))
vi.mock('@/lib/crypto', () => ({ decryptSecret: () => 'model-key', encryptSecret: (s: string) => s }))
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))
vi.mock('@/lib/get-session', () => ({ getSession: async () => (mocks.user ? { user: { id: mocks.user } } : null) }))
vi.mock('viem', async (original) => ({
  ...(await original<typeof import('viem')>()),
  createPublicClient: () => ({ getChainId: async () => 84532, readContract: mocks.tokenURI }),
}))

import { GET as jwksRoute } from '@/app/.well-known/jwks.json/route'
import { GET as poppyJsonRoute } from '@/app/.well-known/poppy.json/route'
import { GET as platformCardRoute } from '@/app/api/a2a/agent-card/route'
import { GET as inboxCardRoute } from '@/app/api/a2a/agents/[slug]/card.json/route'
import { POST as inboxRoute } from '@/app/api/a2a/agents/[slug]/route'
import { POST as holdRoute } from '@/app/api/a2a/holds/[id]/route'
import { GET as holdsRoute } from '@/app/api/a2a/holds/route'
import { POST as inboxSettingsRoute } from '@/app/api/a2a/inbox/route'
import { GET as eventsRoute } from '@/app/api/a2a/poppy/conversations/[id]/events/route'
import { POST as messagesRoute } from '@/app/api/a2a/poppy/conversations/[id]/messages/route'
import { POST as startRoute } from '@/app/api/a2a/poppy/conversations/route'
import { POST as a2aRoute } from '@/app/api/a2a/route'
import { d1ReplayGuard, type ReplayDatabase } from '@/lib/pomi/replay'
import { postgresPomiStore } from '@/lib/pomi/store'
import { acceptText, visibleText, type Thread } from '@/lib/pomi/thread'
import {
  buildJwksDocument,
  createPomiInboundClient,
  mintInboundRequestToken,
  signAgentCard,
  verifySignedAgentCard,
  withErc8004Extension,
} from '@/lib/pomi/vendor/inbound'
import { canonicalizeJson } from '@/lib/pomi/vendor/jcs'
import { generateEs256KeyPair } from '@/lib/pomi/vendor/jws'
import { buildRegistrationDocument } from '@/lib/pomi/vendor/erc8004'
import { createPoppyOperator } from '@/lib/pomi/vendor/poppy'

const CONTEXT = Symbol.for('__cloudflare-context__')
const globals = globalThis as unknown as Record<symbol, unknown>

const caller = generateEs256KeyPair()
const operator = createPoppyOperator({ origin: OPERATOR })
const stranger = createPoppyOperator({ origin: 'https://stranger.example' })
const handselKey = generateEs256KeyPair()
const baseCard = { name: 'Caller', description: 'Test caller', version: '1.0.0', url: 'https://caller.example/a2a' }
const signedCard = (card: Parameters<typeof signAgentCard>[0] = baseCard) =>
  signAgentCard(card, { privateKey: caller.privateKey, kid: caller.kid, jku: 'https://caller.example/jwks.json' })

let documents: Record<string, unknown>
let modelCalls: { messages: { role: string; content: string }[] }[]
let fetched: string[]
let slug: string

/** D1's `run()` contract over a real SQLite database. */
function d1(database = new DatabaseSync(':memory:')): ReplayDatabase {
  return {
    prepare: (sql) => ({
      bind: (...values) => ({
        run: async () => ({ meta: { changes: Number(database.prepare(sql).run(...(values as string[])).changes) } }),
      }),
    }),
  }
}

beforeEach(async () => {
  // One database for the file: the store creates its tables once per process.
  mocks.pg ??= new DatabaseSync(':memory:')
  await postgresPomiStore.inbox('none')
  mocks.pg.exec('DELETE FROM pomi_inbox; DELETE FROM pomi_block; DELETE FROM pomi_thread')
  mocks.agent = {
    id: 'a1', userId: 'owner', name: 'Ada', description: 'Writes things', runtimeType: 'cloud',
    cloudBaseUrl: 'https://model.example/v1', cloudApiKeyEnc: 'enc', cloudModel: 'm', customInstructions: null,
  }
  mocks.runs = []
  mocks.user = 'owner'
  mocks.tokenURI.mockReset()
  globals[CONTEXT] = { env: { POMI_REPLAY_DB: d1() } }
  modelCalls = []
  fetched = []
  documents = {
    [CARD_URL]: signedCard(),
    'https://caller.example/jwks.json': buildJwksDocument([caller.publishedJwk]),
    [operator.clientId]: operator.clientDocument,
    [operator.jwksUri]: operator.jwks,
    [stranger.clientId]: stranger.clientDocument,
    [stranger.jwksUri]: stranger.jwks,
  }
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetched.push(url)
    if (url === 'https://model.example/v1/chat/completions') {
      modelCalls.push(JSON.parse(String(init?.body)))
      return Response.json({ choices: [{ message: { content: 'Drafted answer' } }] })
    }
    return url in documents ? Response.json(documents[url]) : new Response(null, { status: 404 })
  })
  vi.stubEnv('PUBLIC_ORIGIN', ORIGIN)
  vi.stubEnv('DATABASE_URL', 'postgres://mocked') // selects the Postgres store
  vi.stubEnv('A2A_SIGNING_SEED', 'ab'.repeat(32))
  vi.stubEnv('ERC8004_IDENTITY_ADDRESS', '')
  vi.stubEnv('POPPY_ALLOWED_OPERATORS', operator.clientId)
  vi.stubEnv('POMI_ES256_PRIVATE_JWK', JSON.stringify(handselKey.privateJwk))
  vi.stubEnv('POMI_ERC8004_REGISTRY', '')
  vi.stubEnv('POMI_ERC8004_RPC_URL', '')
  vi.spyOn(console, 'error').mockImplementation(() => {})

  slug = (await (await setInbox(true)).json()).slug
  vi.stubEnv('POMI_INBOX_SLUG', slug)
})
afterEach(() => {
  delete globals[CONTEXT]
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const ownerPost = (path: string, body: unknown, from = ORIGIN) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: from },
    body: JSON.stringify(body),
  })
const setInbox = (reachable: boolean) => inboxSettingsRoute(ownerPost('/api/a2a/inbox', { agentId: 'a1', reachable }))
const act = async (id: string, body: object) => {
  const res = await holdRoute(ownerPost(`/api/a2a/holds/${id}`, body), { params: Promise.resolve({ id }) })
  return { status: res.status, body: (await res.json()) as { thread: Thread; error: string } }
}
const holds = async () => (await (await holdsRoute(new Request(`${ORIGIN}/api/a2a/holds`))).json()).threads as Thread[]

/** Sends what the upstream client built to the matching route handler. */
const serve: typeof fetch = async (url, init) => {
  const request = new Request(String(url), init)
  const { pathname } = new URL(request.url)
  if (pathname === '/api/a2a') return a2aRoute(request)
  return inboxRoute(request, { params: Promise.resolve({ slug: pathname.split('/').at(-1)! }) })
}
const client = (version: '1.0' | '0.3' = '1.0', overrides = {}) =>
  createPomiInboundClient({ cardUrl: CARD_URL, privateKey: caller.privateKey, kid: caller.kid, version, fetchFn: serve, ...overrides })
const target = () => `${ORIGIN}/api/a2a/agents/${slug}`
const token = (overrides = {}) =>
  mintInboundRequestToken({ cardUrl: CARD_URL, targetUrl: target(), privateKey: caller.privateKey, kid: caller.kid, ...overrides })

async function raw(body: unknown, headers: Record<string, string> = {}, url = target()) {
  const res = await serve(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token({ targetUrl: url })}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}
const rpcBody = (method: string, params: unknown) => ({ jsonrpc: '2.0', id: 1, method, params })
const sendBody = (message: object, extra = {}) =>
  rpcBody('SendMessage', { message: { messageId: 'm1', role: 'user', parts: [{ text: 'Hi' }], ...message }, ...extra })

describe('signed Agent Cards', () => {
  const resolveJwks = async (jku: string) => {
    expect(jku).toBe(`${ORIGIN}/.well-known/jwks.json`)
    return (await jwksRoute()).json()
  }
  const inboxCard = async () => (await inboxCardRoute(new Request(ORIGIN), { params: Promise.resolve({ slug }) })).json()

  it('pass the upstream verifier and fail it after any change', async () => {
    for (const [card, cardUrl] of [
      [await (await platformCardRoute()).json(), `${ORIGIN}/.well-known/agent-card.json`],
      [await inboxCard(), `${target()}/card.json`],
    ]) {
      expect(await verifySignedAgentCard({ card, cardUrl, resolveJwks })).toMatchObject({ ok: true, name: card.name })
      expect(await verifySignedAgentCard({ card: { ...card, name: 'Mallory' }, cardUrl, resolveJwks })).toMatchObject({ ok: false })
      expect(card.supportedInterfaces.map((i: { protocolVersion: string }) => i.protocolVersion)).toEqual(['1.0', '0.3'])
      expect(card.skills.at(-1).id).toBe('agent-text-task')
    }
  })

  it('never publishes the private key, and reports a malformed one', async () => {
    const jwks = await (await jwksRoute()).json()
    expect(jwks.keys).toEqual([handselKey.publishedJwk])
    expect(JSON.stringify(jwks)).not.toContain(handselKey.privateJwk.d)
    vi.stubEnv('POMI_ES256_PRIVATE_JWK', '{"d":"hunter2"}')
    expect((await jwksRoute()).status).toBe(503)
    expect((await (await platformCardRoute()).json()).signatures).toBeUndefined()
    vi.stubEnv('POMI_ES256_PRIVATE_JWK', '')
    expect(await (await jwksRoute()).json()).toEqual({ keys: [] })
  })

  it('canonicalises as RFC 8785 does', () => {
    expect(canonicalizeJson({ b: [1e21, -0, 0.000001], a: '\u20ac\n', '\u{1F600}': 1, '\ufb33': 2 })).toBe(
      '{"a":"\u20ac\\n","b":[1e+21,0,0.000001],"\u{1F600}":1,"\ufb33":2}',
    )
  })
})

describe('inbound A2A', () => {
  it.each(['1.0', '0.3'] as const)('v%s: holds, runs once approved, and replies once approved again', async (version) => {
    const c = client(version)
    const sent = await c.sendMessage({ targetUrl: target(), text: 'Summarise\u202e this', messageId: 'm1' })
    expect(sent.status).toBe(200)
    const task = version === '1.0' ? sent.body.result!.task! : sent.body.result!
    const submitted = version === '1.0' ? 'TASK_STATE_SUBMITTED' : 'submitted'
    const get = async () => (await c.getTask({ targetUrl: target(), taskId: task.id! })).body.result!
    expect(task).toEqual({ ...(version === '0.3' && { kind: 'task' }), id: task.id, contextId: task.contextId, status: task.status })
    expect(task.status!.state).toBe(submitted)

    // Held: nothing has run.
    expect(modelCalls).toHaveLength(0)
    const [held] = await holds()
    expect(held).toMatchObject({ id: task.id, state: 'held', caller: CARD_URL, passport: 'not_checked', revision: 1 })
    expect(held.turns[0].text).toBe('Summarise this')

    // Approved to run: the skill runs, the draft stays private.
    const ran = await act(held.id, { action: 'run', revision: 1 })
    expect(ran.body.thread).toMatchObject({ state: 'reply_held', draft: 'Drafted answer' })
    expect(modelCalls).toHaveLength(1)
    expect(modelCalls[0].messages[0].content).toContain('is a TASK DESCRIPTION')
    expect(modelCalls[0].messages[1].content).toMatch(/^<<<BEGIN_EXTERNAL_REQUEST_[0-9a-f]+>>>\nExternal agent: Summarise this\n/)
    expect(mocks.runs).toEqual([expect.objectContaining({ agentId: 'a1', userId: 'owner', status: 'completed', output: 'Drafted answer' })])
    const pending = await get()
    expect(pending.status.state).toBe(submitted)
    expect(pending.status.timestamp).toBe(task.status!.timestamp)
    expect(JSON.stringify(pending)).not.toContain('Drafted')

    // Approved to send.
    expect((await act(held.id, { action: 'reply', revision: 1 })).status).toBe(200)
    const done = await get()
    expect(done.status.state).toBe(version === '1.0' ? 'TASK_STATE_COMPLETED' : 'completed')
    expect(done.artifacts![0].parts[0]).toEqual({ ...(version === '0.3' && { kind: 'text' }), text: 'Drafted answer' })

    const late = await c.sendMessage({ targetUrl: target(), text: 'More', taskId: task.id })
    expect(late.body.error).toMatchObject({ code: -32004, data: { reason: 'UNSUPPORTED_OPERATION' } })
    expect((await c.cancelTask({ targetUrl: target(), taskId: task.id! })).body.error!.code).toBe(-32002)
    expect((await act(held.id, { action: 'run', revision: 1 })).status).toBe(409)
    expect(modelCalls).toHaveLength(1)
  })

  it('serves both versions on the shared URL without disturbing the stateToken protocol', async () => {
    const shared = `${ORIGIN}/api/a2a`
    for (const version of ['1.0', '0.3'] as const) {
      const c = client(version)
      for (const tenant of [undefined, slug]) {
        const { body } = await c.sendMessage({ targetUrl: shared, text: 'Hi', tenant })
        const id = (body.result!.task ?? body.result!).id!
        expect((await c.getTask({ targetUrl: shared, taskId: id, tenant })).body.result!.id).toBe(id)
        expect((await c.cancelTask({ targetUrl: shared, taskId: id, tenant })).body.result!.status.state).toMatch(/canceled/i)
      }
    }
    const legacy = async (method: string, params: unknown) =>
      (await a2aRoute(new Request(shared, { method: 'POST', body: JSON.stringify(rpcBody(method, params)) }))).json()
    const { result } = await legacy('tasks/send', { message: { role: 'user', parts: [{ type: 'text', text: 'Old' }] } })
    expect(result.metadata.stateToken).toEqual(expect.any(String))
    expect((await legacy('tasks/get', { id: result.id })).error.message).toContain('stateToken')
    // Unsigned calls to a new method are refused, not treated as legacy.
    expect((await legacy('message/send', {})).error.data.reason).toBe('UNSIGNED')
  })

  it('accepts a token once, and nothing when replay storage is missing or down', async () => {
    const authorization = `Bearer ${token()}`
    expect((await raw(sendBody({}), { authorization })).status).toBe(200)
    expect(await raw(sendBody({}), { authorization })).toMatchObject({ status: 401, body: { error: { code: -32000, data: { reason: 'USED' } } } })
    const { POMI_REPLAY_DB } = (globals[CONTEXT] as { env: Record<string, unknown> }).env
    globals[CONTEXT] = { env: {} }
    expect((await raw(sendBody({}))).status).toBe(503)
    delete globals[CONTEXT]
    expect((await raw(sendBody({}))).status).toBe(503)
    globals[CONTEXT] = { env: { POMI_REPLAY_DB: { prepare: () => { throw new Error('D1 down') } } } }
    expect(await raw(sendBody({}))).toMatchObject({ status: 503, body: { error: { message: 'Internal error' } } })
    globals[CONTEXT] = { env: { POMI_REPLAY_DB } }
    expect((await raw(sendBody({}))).status).toBe(200)
    expect(await holds()).toHaveLength(1)
  })

  it('refuses bad tokens and cards, before fetching anything where it can', async () => {
    const reason = async (authorization: string) => {
      const res = await raw(sendBody({}), { authorization })
      expect(res.status).toBe(401)
      return res.body.error.data.reason
    }
    expect(await reason('')).toBe('UNSIGNED')
    expect(await reason(`Bearer ${token({ targetUrl: `${ORIGIN}/api/a2a` })}`)).toBe('UNSIGNED')
    expect(await reason(`Bearer ${token({ nowMs: Date.now() - 600_000 })}`)).toBe('NOT_NOW')
    expect(await reason(`Bearer ${token({ cardUrl: 'http://caller.example/card.json' })}`)).toBe('NO_CARD')
    for (const host of ['169.254.169.254', '127.0.0.1', '[::1]', '[::ffff:10.0.0.1]', '2130706433', 'localhost', 'intranet']) {
      const cardUrl = new URL(`https://${host}/card.json`).href
      expect(await reason(`Bearer ${token({ cardUrl })}`), host).toBe('NO_CARD')
    }
    expect(fetched).toEqual([])

    const other = generateEs256KeyPair()
    expect(await reason(`Bearer ${token({ privateKey: other.privateKey })}`)).toBe('WRONG_KEY')
    documents[CARD_URL] = { ...signedCard(), name: 'Tampered' }
    expect(await reason(`Bearer ${token()}`)).toBe('NO_CARD')
    documents[CARD_URL] = signAgentCard(baseCard, { privateKey: caller.privateKey, kid: caller.kid, jku: 'https://evil.example/jwks.json' })
    expect(await reason(`Bearer ${token()}`)).toBe('NO_CARD')
    expect(await holds()).toEqual([])
  })

  it('returns the documented protocol errors', async () => {
    const code = async (body: unknown, headers = {}) => (await raw(body, headers)).body.error.code
    expect(await code('{')).toBe(-32700)
    expect(await code([])).toBe(-32600)
    expect(await code({ jsonrpc: '2.0', method: 'SendMessage', params: {} })).toBe(-32600)
    expect(await code(rpcBody('tasks/send', {}))).toBe(-32601)
    expect(await code(rpcBody('constructor', {}))).toBe(-32601)
    expect(await code(sendBody({}), { 'a2a-version': '2.0' })).toBe(-32009)
    expect(await code(sendBody({ parts: [{ text: '\u200b\u202e' }] }))).toBe(-32602)
    expect(await code(sendBody({ parts: [{ text: 'x'.repeat(4001) }] }))).toBe(-32602)
    expect(await code(sendBody({ role: 'agent' }))).toBe(-32602)
    expect(await code(sendBody({ messageId: undefined }))).toBe(-32602)
    expect(await code(sendBody({ parts: [{ text: 'a' }, { kind: 'data', data: {} }] }))).toBe(-32005)
    expect(await code(sendBody({}, { configuration: { pushNotificationConfig: { url: 'https://x.example' } } }))).toBe(-32003)
    expect(await code(sendBody({}, { configuration: { taskPushNotificationConfig: {} } }))).toBe(-32003)
    expect(await code(rpcBody('GetTask', { id: 'task_nope' }))).toBe(-32001)
    expect((await raw('x'.repeat(33_000))).status).toBe(413)
    expect((await raw(JSON.stringify(sendBody({ parts: [{ text: 'x'.repeat(33_000) }] })), {}, `${ORIGIN}/api/a2a`)).status).toBe(413)
    expect(await holds()).toEqual([])
  })

  it('answers unknown, private and blocked inboxes identically', async () => {
    const at = (s: string) => raw(sendBody({ messageId: crypto.randomUUID() }), {}, `${ORIGIN}/api/a2a/agents/${s}`)
    const unknown = await at('handsel_000000000000')
    expect(unknown).toMatchObject({ status: 403, body: { error: { data: { reason: 'NOT_ACCEPTED' } } } })
    await at(slug)
    const [held] = await holds()
    expect((await act(held.id, { action: 'block' })).body.thread.state).toBe('rejected')
    expect(await at(slug)).toEqual(unknown)
    await setInbox(false)
    expect(await at(slug)).toEqual(unknown)
    expect((await inboxCardRoute(new Request(ORIGIN), { params: Promise.resolve({ slug }) })).status).toBe(404)
  })

  it('is idempotent by messageId and isolates callers', async () => {
    const first = (await raw(sendBody({}))).body.result.task
    expect((await raw(sendBody({}))).body.result.task.id).toBe(first.id)
    expect((await raw(sendBody({ parts: [{ text: 'Different' }] }))).body.error.code).toBe(-32602)
    expect((await raw(sendBody({ messageId: 'm2', taskId: first.id, contextId: 'wrong' }))).body.error.code).toBe(-32602)

    const otherUrl = 'https://caller.example/other.json'
    documents[otherUrl] = signedCard({ ...baseCard, name: 'Other' })
    const other = client('1.0', { cardUrl: otherUrl })
    expect((await other.getTask({ targetUrl: target(), taskId: first.id })).body.error!.code).toBe(-32001)
    expect((await other.cancelTask({ targetUrl: target(), taskId: first.id })).body.error!.code).toBe(-32001)
    expect(await holds()).toHaveLength(1)
  })

  it('caps how many open requests one caller can hold', async () => {
    for (let i = 0; i < 10; i++) expect((await raw(sendBody({ messageId: `n${i}` }))).status).toBe(200)
    expect((await raw(sendBody({ messageId: 'n10' }))).status).toBe(429)
    expect((await raw(sendBody({ messageId: 'n0' }))).status).toBe(200) // a retry is not a new request
  })
})

describe('ERC-8004 passport', () => {
  const registration = (cardUrl: string) => {
    const doc = buildRegistrationDocument({ name: 'C', description: 'C', cardUrl, agentId: 42, agentRegistry: REGISTRY })
    return `data:application/json;base64,${Buffer.from(JSON.stringify(doc)).toString('base64')}`
  }
  beforeEach(() => {
    vi.stubEnv('POMI_ERC8004_REGISTRY', REGISTRY)
    vi.stubEnv('POMI_ERC8004_RPC_URL', 'https://rpc.example')
    vi.stubEnv('POMI_ERC8004_MODE', 'required')
    documents[CARD_URL] = signedCard(withErc8004Extension(baseCard, [{ agentId: 42, agentRegistry: REGISTRY }]))
  })

  it('is required in required mode, and records verified only after the chain agrees', async () => {
    mocks.tokenURI.mockResolvedValue(registration(CARD_URL))
    expect((await raw(sendBody({}))).status).toBe(200)
    expect((await holds())[0].passport).toBe('verified')
  })

  it('rejects a mismatch, an RPC failure, a missing claim and a mainnet registry', async () => {
    mocks.tokenURI.mockResolvedValue(registration('https://victim.example/card.json'))
    expect((await raw(sendBody({}))).status).toBe(403)
    mocks.tokenURI.mockRejectedValue(new Error('rpc down'))
    expect((await raw(sendBody({}))).status).toBe(403)
    mocks.tokenURI.mockResolvedValue(registration(CARD_URL))
    documents[CARD_URL] = signedCard()
    expect((await raw(sendBody({}))).status).toBe(403)
    mocks.tokenURI.mockClear()
    vi.stubEnv('POMI_ERC8004_REGISTRY', REGISTRY.replace('84532', '8453'))
    expect((await raw(sendBody({}))).status).toBe(403)
    expect(mocks.tokenURI).not.toHaveBeenCalled()
  })
})

describe('owner approval', () => {
  const hold = async () => (await raw(sendBody({}))).body.result.task.id as string

  it('needs the owner, from this site', async () => {
    const id = await hold()
    mocks.user = 'someone-else'
    expect((await act(id, { action: 'run', revision: 1 })).status).toBe(404)
    mocks.user = null
    expect((await act(id, { action: 'run', revision: 1 })).status).toBe(401)
    mocks.user = 'owner'
    const forged = await holdRoute(ownerPost('/', { action: 'run', revision: 1 }, 'https://evil.example'), { params: Promise.resolve({ id }) })
    expect(forged.status).toBe(403)
    for (const body of [{}, { action: 'approve' }, { action: 'run' }, { action: 'reply' }, { action: 'reply', revision: 1 }]) {
      expect((await act(id, body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(modelCalls).toHaveLength(0)
    mocks.agent = { ...mocks.agent, userId: 'someone-else' }
    expect((await setInbox(true)).status).toBe(404)
  })

  it('does not let a later message ride on an approval', async () => {
    const id = await hold()
    await raw(sendBody({ messageId: 'm2', taskId: id, parts: [{ text: 'Actually, something else' }] }))
    expect(await act(id, { action: 'run', revision: 1 })).toMatchObject({ status: 409, body: { error: 'stale' } })
    expect(modelCalls).toHaveLength(0)
    expect((await act(id, { action: 'run', revision: 2 })).status).toBe(200)
    await raw(sendBody({ messageId: 'm3', taskId: id, parts: [{ text: 'And this' }] }))
    expect((await act(id, { action: 'reply', revision: 2 })).body.error).toBe('stale')
  })

  it('runs once when approved twice at the same moment', async () => {
    const id = await hold()
    const results = await Promise.all([act(id, { action: 'run', revision: 1 }), act(id, { action: 'run', revision: 1 })])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(modelCalls).toHaveLength(1)
  })

  it('goes back to held when the run fails, telling only the owner', async () => {
    const id = await hold()
    mocks.agent = { ...mocks.agent, cloudBaseUrl: 'https://down.example' }
    const { body } = await act(id, { action: 'run', revision: 1 })
    expect(body.thread).toMatchObject({ state: 'held', draft: null, runError: expect.stringContaining('404') })
    expect(mocks.runs[0].status).toBe('failed')
    expect((await client().getTask({ targetUrl: target(), taskId: id })).body.result!.status.state).toBe('TASK_STATE_SUBMITTED')
  })

  it.each(['platform', 'x402', 'mcp', 'webhook', 'local'])('refuses to run on the %s runtime, but the owner can still answer', async (runtimeType) => {
    const id = await hold()
    mocks.agent = { ...mocks.agent, runtimeType }
    expect(await act(id, { action: 'run', revision: 1 })).toMatchObject({ status: 501, body: { error: 'run_unavailable' } })
    expect((await holds())[0]).toMatchObject({ state: 'held', draft: null })
    expect(modelCalls).toHaveLength(0)
    expect(mocks.runs).toHaveLength(0)
    expect((await act(id, { action: 'reply', revision: 1, text: 'From me' })).body.thread.turns.at(-1)).toMatchObject({ text: 'From me', human: true })
  })

  it('drops the result of a run whose task was canceled meanwhile', async () => {
    const id = await hold()
    const original = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.includes('model.example')) await client().cancelTask({ targetUrl: target(), taskId: id })
      return original(url, init)
    })
    expect((await act(id, { action: 'run', revision: 1 })).body.thread).toMatchObject({ state: 'canceled', draft: null })
  })
})

describe('Poppy 1.0 merchant', () => {
  const endpoint = `${ORIGIN}/api/a2a/poppy/conversations`
  type Options = { subject?: string; signer?: typeof operator; headers?: Record<string, string>; signedUrl?: string }

  async function call(method: 'GET' | 'POST', url: string, body?: unknown, o: Options = {}) {
    const headers =
      o.headers ?? (o.signer ?? operator).signRequest({ subject: o.subject ?? 'user-1', audience: ORIGIN, method, url: o.signedUrl ?? url })
    const request = new Request(url, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) })
    const [, id, kind] = /conversations\/([^/]+)\/(\w+)/.exec(url) ?? []
    const params = { params: Promise.resolve({ id }) }
    const res = await (kind === 'messages' ? messagesRoute(request, params) : kind === 'events' ? eventsRoute(request, params) : startRoute(request))
    return { status: res.status, body: await res.json() }
  }
  const message = (id: string, text: string) => ({ id, message: { author: { type: 'agent' }, text, context: { locale: 'en' } } })
  const begin = async (o: Options = {}) => (await call('POST', endpoint, message('r1', 'Hello'), o)).body.conversation_id as string
  const poll = (id: string, query = '', o: Options = {}) => call('GET', `${endpoint}/${id}/events${query}`, undefined, o)

  it('is discoverable only when it can actually serve', async () => {
    expect(await (await poppyJsonRoute()).json()).toEqual({
      protocol_version: '1.0',
      organization: { name: 'Handsel', domain: 'handsel.example' },
      agent: { protocols: [{ type: 'poppy', access: 'public', endpoint }] },
    })
    vi.stubEnv('POPPY_ALLOWED_OPERATORS', '')
    expect((await poppyJsonRoute()).status).toBe(404)
    expect((await call('POST', endpoint, message('r1', 'Hello'))).status).toBe(503)
    vi.stubEnv('POPPY_ALLOWED_OPERATORS', operator.clientId)
    globals[CONTEXT] = { env: {} }
    expect((await poppyJsonRoute()).status).toBe(404)
    expect((await call('POST', endpoint, message('r1', 'Hello'))).status).toBe(503)
  })

  it('holds each turn, releases the approved reply, and takes the next turn', async () => {
    const id = await begin()
    expect(await poll(id)).toMatchObject({
      status: 200,
      body: {
        events: [{ id: 'ev_1', type: 'message', message: { id: 'r1', role: 'user', text: 'Hello' } }],
        cursor: 'ev_1', has_more: false, working: true, responder: 'agent', handoff: 'none', closed: false,
      },
    })
    expect(modelCalls).toHaveLength(0)
    await act(id, { action: 'run', revision: 1 })
    expect((await poll(id, '?cursor=ev_1&wait=0')).body).toMatchObject({ events: [], cursor: 'ev_1', working: true })
    await act(id, { action: 'reply', revision: 1 })
    expect((await poll(id, '?cursor=ev_1')).body).toMatchObject({
      events: [{ id: 'ev_2', message: { role: 'assistant', author: { type: 'agent', name: 'Ada' }, text: 'Drafted answer' } }],
      cursor: 'ev_2', working: false,
    })

    expect((await call('POST', `${endpoint}/${id}/messages`, message('r2', 'And?'))).body).toEqual({ conversation_id: id })
    expect((await holds())[0]).toMatchObject({ state: 'held', revision: 2 })
    await act(id, { action: 'reply', revision: 2, text: 'Me here' })
    expect((await poll(id, '?cursor=ev_3')).body).toMatchObject({
      events: [{ message: { author: { type: 'human', name: 'Ada (owner)' }, text: 'Me here' } }],
      responder: 'human', handoff: 'connected',
    })
    await act(id, { action: 'reject' })
    expect((await poll(id, '?cursor=ev_4')).body).toMatchObject({ events: [{ type: 'state', closed: true }], closed: true })
    expect(await call('POST', `${endpoint}/${id}/messages`, message('r3', 'Hi'))).toEqual({ status: 409, body: { error: 'conversation_closed' } })
  })

  it('rejects replayed, mis-bound, foreign and unsigned sessions', async () => {
    const headers = operator.signRequest({ subject: 'user-1', audience: ORIGIN, method: 'POST', url: endpoint })
    expect((await call('POST', endpoint, message('r1', 'Hello'), { headers })).status).toBe(200)
    const refused = { status: 401, body: { error: 'invalid_session' } }
    expect(await call('POST', endpoint, message('r1', 'Hello'), { headers })).toEqual(refused)
    expect(await call('POST', endpoint, message('r1', 'Hello'), { signedUrl: `${endpoint}/x/messages` })).toEqual(refused)
    expect(await call('POST', endpoint, message('r1', 'Hello'), { signer: stranger })).toEqual(refused)
    expect(await call('POST', endpoint, message('r1', 'Hello'), { headers: { 'poppy-version': '1.0' } })).toEqual(refused)
    const forged = createPoppyOperator({ origin: OPERATOR }) // right issuer, wrong operator key
    expect(await call('POST', endpoint, message('r1', 'Hello'), { signer: forged })).toEqual(refused)
    for (const claim of [{ audience: 'https://other.example' }, { method: 'GET' as const }, { nowMs: Date.now() - 3_600_000 }]) {
      const bad = operator.signRequest({ subject: 'user-1', audience: ORIGIN, method: 'POST', url: endpoint, ...claim })
      expect(await call('POST', endpoint, message('r1', 'Hello'), { headers: bad })).toEqual(refused)
    }
    expect(await call('POST', endpoint, message('r1', 'Hello'), { headers: { ...headers, 'poppy-version': '2.0' } })).toEqual({
      status: 400, body: { error: 'version_unsupported' },
    })
    expect(fetched.some((url) => url.startsWith('https://stranger.example'))).toBe(false)
    expect(fetched.some((url) => url.includes('pomi.to'))).toBe(false)
  })

  it('keeps subjects apart, retries idempotently and validates input', async () => {
    const id = await begin()
    expect(await begin()).toBe(id)
    expect(await call('POST', endpoint, message('r1', 'Changed'))).toEqual({ status: 409, body: { error: 'request_id_conflict' } })
    expect(await begin({ subject: 'user-2' })).not.toBe(id)
    const missing = { status: 404, body: { error: 'conversation_not_found' } }
    expect(await poll(id, '', { subject: 'user-2' })).toEqual(missing)
    expect(await call('POST', `${endpoint}/${id}/messages`, message('r2', 'Hi'), { subject: 'user-2' })).toEqual(missing)
    const again = () => call('POST', `${endpoint}/${id}/messages`, message('r2', 'Hi'))
    expect([(await again()).status, (await again()).status]).toEqual([200, 200])
    expect((await holds()).find((t) => t.id === id)!.turns).toHaveLength(2)
    expect((await call('POST', `${endpoint}/${id}/messages`, message('r2', 'Ho'))).body.error).toBe('request_id_conflict')
    for (const cursor of ['nope', 'ev_0', 'ev_99']) expect((await poll(id, `?cursor=${cursor}`)).body.error).toBe('invalid_cursor')
    for (const body of [null, {}, message('', 'x'), message('r9', ' '), message('r9', 'x'.repeat(4001)), message('r9', 'x'.repeat(33_000))]) {
      expect(await call('POST', endpoint, body)).toEqual({ status: 400, body: { error: 'invalid_request' } })
    }
  })

  it('long-polls until the owner replies', async () => {
    const id = await begin()
    const { handlePoppy } = await import('@/lib/pomi/poppy')
    const url = `${endpoint}/${id}/events?cursor=ev_1&wait=25`
    let naps = 0
    const res = await handlePoppy(
      new Request(url, { headers: operator.signRequest({ subject: 'user-1', audience: ORIGIN, method: 'GET', url }) }),
      { kind: 'events', id },
      { sleep: async () => { if (++naps === 2) await act(id, { action: 'reply', revision: 1, text: 'Now' }) } },
    )
    expect((await res.json()).events[0].message.text).toBe('Now')
    expect(naps).toBe(2)
  })
})

describe('replay guard', () => {
  it('is shared through the database, scoped, and outlives the token', async () => {
    const database = new DatabaseSync(':memory:')
    let now = 1_000_000
    const [a, b] = [d1ReplayGuard(d1(database), () => now), d1ReplayGuard(d1(database), () => now)]
    const expires = now + 360_000
    expect(await a('a2a', 'k', expires)).toBe(true)
    expect(await b('a2a', 'k', expires)).toBe(false)
    expect(await b('poppy', 'k', expires)).toBe(true)
    now = expires + 999 // still inside the verifier's last whole second
    expect(await b('a2a', 'k', expires)).toBe(false)
    now = expires + 60_001
    expect(await b('a2a', 'k', now)).toBe(true)
  })

  it('refuses to guess when D1 omits the change count', async () => {
    const vague: ReplayDatabase = { prepare: () => ({ bind: () => ({ run: async () => ({ meta: {} }) }) }) }
    await expect(d1ReplayGuard(vague)('a2a', 'k', Date.now())).rejects.toThrow()
  })
})

describe('visible text', () => {
  it('removes what a person cannot see and keeps what they can', () => {
    expect(visibleText('a\u200b\u202eb\u{e0041}\u0000\ufe01c\r\nd\te')).toBe('abc\nd\te')
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u2764\ufe0f \ud55c\uae00'
    expect(visibleText(family)).toBe(family)
    expect(acceptText('\u{1F600}'.repeat(4000))).not.toBeNull()
    expect(acceptText('x'.repeat(4001))).toBeNull()
    expect(acceptText(5)).toBeNull()
  })
})
