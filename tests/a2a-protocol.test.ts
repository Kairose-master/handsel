import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const REGISTRY = '0x1111111111111111111111111111111111111111'
const ORIGIN = 'https://handsel.example'

const mocks = vi.hoisted(() => ({
  agents: [] as Record<string, unknown>[],
  ledger: new Map<string, string>(),
  dbDown: false,
  readContract: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => mocks.agents }) }) },
  pool: {
    query: async (sql: string, args: unknown[] = []) => {
      if (mocks.dbDown) throw new Error('connect ECONNREFUSED secret-host')
      if (sql.includes('INSERT')) {
        const key = `${args[0]}#${args[1]}`
        if (mocks.ledger.has(key)) return { rowCount: 0, rows: [] }
        mocks.ledger.set(key, args[2] as string)
        return { rowCount: 1, rows: [] }
      }
      if (sql.includes('SELECT')) {
        const rows = [...mocks.ledger]
          .filter(([k]) => k.startsWith(`${args[0]}#`))
          .sort(([a], [b]) => Number(b.split('#')[1]) - Number(a.split('#')[1]))
          .map(([, token]) => ({ token }))
        return { rowCount: rows.length, rows: rows.slice(0, 1) }
      }
      return { rowCount: 0, rows: [] }
    },
  },
}))
vi.mock('@/lib/onchain/clients', () => ({ publicClient: () => ({ readContract: mocks.readContract }) }))
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))

import { GET as getPlatformCard } from '@/app/api/a2a/agent-card/route'
import { POST } from '@/app/api/a2a/route'
import { GET as getAgentCard } from '@/app/api/agents/[id]/card/route'
import { verifyBidirectionalBinding, type AgentCard } from '@/lib/a2a/agent-card'
import {
  advanceTask,
  canTransition,
  handleJsonRpc,
  signCapsule,
  TASK_STATES,
  TASK_TTL_MS,
  verifyCapsule,
  type TaskStore,
} from '@/lib/a2a/tasks'
import { buildErc8004FeedbackPayload, validateErc8004Feedback } from '@/lib/onchain/erc8004-feedback'

beforeEach(() => {
  mocks.agents = []
  mocks.ledger.clear()
  mocks.dbDown = false
  mocks.readContract.mockReset()
  vi.stubEnv('PUBLIC_ORIGIN', ORIGIN)
  vi.stubEnv('A2A_SIGNING_SEED', 'ab'.repeat(32))
  vi.stubEnv('ERC8004_IDENTITY_ADDRESS', REGISTRY)
  vi.stubEnv('ERC8004_PLATFORM_AGENT_ID', '7')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const message = { role: 'user', parts: [{ type: 'text', text: 'Summarize this' }] }

async function post(body: unknown, query = '') {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  return POST(new Request(`${ORIGIN}/api/a2a${query}`, { method: 'POST', body: raw }))
}
async function rpc(method: string, params?: unknown, query = '') {
  return (await post({ jsonrpc: '2.0', id: 1, method, params }, query)).json()
}
const withToken = (task: { id: string; metadata: { stateToken: string } }) => ({
  id: task.id,
  metadata: { stateToken: task.metadata.stateToken },
})

describe('GET /api/a2a/agent-card', () => {
  const load = async () => (await (await getPlatformCard()).json()) as AgentCard

  it('serves the standard card with a binding the registry confirms', async () => {
    mocks.readContract.mockResolvedValue(`${ORIGIN}/api/a2a/agent-card`)
    const res = await getPlatformCard()
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
    const card = await res.json()
    expect(card).toMatchObject({
      name: 'Handsel',
      description: expect.any(String),
      url: `${ORIGIN}/api/a2a`,
      version: expect.any(String),
      capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: true },
      defaultInputModes: expect.arrayContaining(['text/plain']),
      defaultOutputModes: expect.arrayContaining(['text/plain']),
      authentication: { schemes: [] },
      handsel: {
        stateless: true,
        escrowModes: ['hash_commit_reveal', 'independent_evaluator'],
        receiptAlgorithm: 'Ed25519',
      },
      erc8004: { identityRegistry: REGISTRY, tokenId: '7', domain: 'handsel.example', verified: true },
    })
    expect(card.skills[0]).toMatchObject({ id: expect.any(String), name: expect.any(String), tags: expect.any(Array) })
    expect(Object.keys(card.erc8004).sort()).toEqual(
      ['bindingHash', 'chainId', 'domain', 'identityRegistry', 'tokenId', 'verified'],
    )
    expect(verifyBidirectionalBinding(card, 'handsel.example', 7)).toBe(true)
  })

  it('is unverified when the registry points elsewhere, fails, or is not configured', async () => {
    mocks.readContract.mockResolvedValue('https://evil.example/card')
    expect((await load()).erc8004.verified).toBe(false)
    mocks.readContract.mockRejectedValue(new Error('rpc down'))
    const card = await load()
    expect(card.erc8004.verified).toBe(false)
    expect(verifyBidirectionalBinding(card, 'handsel.example', 7)).toBe(false)
    vi.stubEnv('ERC8004_IDENTITY_ADDRESS', '')
    expect((await load()).erc8004).toMatchObject({ identityRegistry: null, bindingHash: null, verified: false })
  })

  it('rejects any binding that does not match the expectation', async () => {
    mocks.readContract.mockResolvedValue(`${ORIGIN}/api/a2a/agent-card`)
    const card = await load()
    const check = (c: unknown) => verifyBidirectionalBinding(c, 'handsel.example', '7')
    expect(check(card)).toBe(true)
    expect(verifyBidirectionalBinding(card, 'evil.example', '7')).toBe(false)
    expect(verifyBidirectionalBinding(card, 'handsel.example', '8')).toBe(false)
    expect(check({ ...card, url: 'https://evil.example/api/a2a' })).toBe(false)
    expect(check({ ...card, erc8004: { ...card.erc8004, chainId: 1 } })).toBe(false)
    expect(check({ ...card, erc8004: { ...card.erc8004, bindingHash: null } })).toBe(false)
    expect(check({ ...card, erc8004: { ...card.erc8004, verified: 'true' } })).toBe(false)
    expect(check(null)).toBe(false)
    expect(check({})).toBe(false)
    const { chainId } = card.erc8004
    const other = `0x${'2'.repeat(40)}`
    expect(verifyBidirectionalBinding(card, 'handsel.example', 7, { chainId, identityRegistry: REGISTRY })).toBe(true)
    expect(verifyBidirectionalBinding(card, 'handsel.example', 7, { chainId, identityRegistry: other })).toBe(false)
  })
})

describe('POST /api/a2a', () => {
  it('sends, reads and cancels a task', async () => {
    const sent = await rpc('tasks/send', { id: 't1', message })
    expect(sent).toMatchObject({ jsonrpc: '2.0', id: 1, result: { id: 't1', status: { state: 'submitted' } } })
    expect(mocks.ledger.size).toBe(0) // sending stores nothing
    const got = await rpc('tasks/get', withToken(sent.result))
    expect(got.result).toEqual(sent.result)
    expect((await rpc('tasks/get', { ...withToken(sent.result), historyLength: 0 })).result.history).toEqual([])

    const canceled = await rpc('tasks/cancel', withToken(sent.result))
    expect(canceled.result.status.state).toBe('canceled')
    expect(canceled.result.metadata.transitions.map((t: { state: string }) => t.state)).toEqual(['submitted', 'canceled'])
  })

  it('does not let the pre-cancel token bring a canceled task back', async () => {
    const { result: old } = await rpc('tasks/send', { id: 't1', message })
    await rpc('tasks/cancel', withToken(old))
    expect((await rpc('tasks/get', withToken(old))).result.status.state).toBe('canceled')
    expect((await rpc('tasks/cancel', withToken(old))).error.code).toBe(-32002)
  })

  it('keeps two clients that picked the same id apart', async () => {
    const { result: a } = await rpc('tasks/send', { id: 'same', message })
    const { result: b } = await rpc('tasks/send', { id: 'same', message })
    await rpc('tasks/cancel', withToken(a))
    expect((await rpc('tasks/get', withToken(b))).result.status.state).toBe('submitted')
  })

  it('fails closed, without leaking detail, when the ledger or key is unavailable', async () => {
    const { result: task } = await rpc('tasks/send', { message })
    mocks.dbDown = true
    const down = await rpc('tasks/get', withToken(task))
    expect(down.error).toEqual({ code: -32603, message: 'Internal error' })
    vi.stubEnv('A2A_SIGNING_SEED', '')
    expect((await rpc('tasks/send', { message })).error.code).toBe(-32603)
  })

  it('returns -32601 for an unknown method', async () => {
    for (const method of ['tasks/unknown', 'constructor']) {
      expect((await rpc(method, {})).error.code).toBe(-32601)
    }
  })

  it('returns -32602 for invalid params', async () => {
    const { result: task } = await rpc('tasks/send', { id: 't1', message })
    const token = task.metadata.stateToken as string
    const [body, signature] = token.split('.')
    const forged = Buffer.from(
      Buffer.from(body, 'base64url').toString().replace('"submitted"', '"completed"'),
    ).toString('base64url')
    const cases: [string, unknown][] = [
      ['tasks/send', undefined],
      ['tasks/send', []],
      ['tasks/send', {}],
      ['tasks/send', { message: { role: 'user', parts: [] } }],
      ['tasks/send', { message: { role: 'agent', parts: message.parts } }],
      ['tasks/send', { message: { role: 'user', parts: [{ type: 'text', text: ' ' }] } }],
      ['tasks/send', { message: { role: 'user', parts: [{ type: 'text', text: 'x'.repeat(40_000) }] } }],
      ['tasks/send', { id: 5, message }],
      ['tasks/send', { ...withToken(task), message }],
      ['tasks/get', {}],
      ['tasks/get', { id: 't1' }],
      ['tasks/get', { id: 'other', metadata: { stateToken: token } }],
      ['tasks/get', { id: 't1', metadata: { stateToken: `${forged}.${signature}` } }],
      ['tasks/get', { id: 't1', metadata: { stateToken: 'garbage' } }],
      ['tasks/get', { ...withToken(task), historyLength: -1 }],
      ['tasks/cancel', { id: 't1' }],
    ]
    for (const [method, params] of cases) {
      expect((await rpc(method, params)).error?.code, `${method} ${JSON.stringify(params)?.slice(0, 80)}`).toBe(-32602)
    }
  })

  it('returns -32600 and -32700 for malformed envelopes', async () => {
    const bad = [[], 1, null, { id: 1, method: 'tasks/get' }, { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: {}, method: 'tasks/get' }]
    for (const body of bad) expect((await (await post(body)).json()).error.code).toBe(-32600)
    expect(await (await post('{')).json()).toMatchObject({ id: null, error: { code: -32700 } })
    expect((await post('x'.repeat(300_000))).status).toBe(413)
  })

  it('answers batches and stays silent on notifications', async () => {
    const note = { jsonrpc: '2.0', method: 'tasks/send', params: { message } }
    expect((await post(note)).status).toBe(204)
    expect((await post([note])).status).toBe(204)
    const mixed = await (await post([note, { ...note, id: 'a' }, 1])).json()
    expect(mixed.map((r: { id: unknown }) => r.id)).toEqual(['a', null])
  })

  it('records the addressed agent and refuses an unknown one', async () => {
    expect((await rpc('tasks/send', { message }, '?agentId=nope')).error.code).toBe(-32602)
    mocks.agents = [{ id: 'a1' }]
    expect((await rpc('tasks/send', { message }, '?agentId=a1')).result.metadata.agentId).toBe('a1')
  })
})

describe('task state machine', () => {
  const start = async () => verifyCapsule((await rpc('tasks/send', { id: 't1', message })).result.metadata.stateToken)

  it('has no way out of a terminal state', () => {
    for (const from of ['completed', 'failed', 'canceled'] as const) {
      for (const to of TASK_STATES) expect(canTransition(from, to)).toBe(false)
    }
  })

  it('completes only on a passing verdict', async () => {
    const working = advanceTask(await start(), 'working')
    expect(() => advanceTask(working, 'completed')).toThrow()
    expect(() => advanceTask(working, 'completed', { verdict: { passed: null } })).toThrow()
    expect(() => advanceTask(working, 'completed', { verdict: { passed: false } })).toThrow()
    expect(advanceTask(working, 'completed', { verdict: { passed: true } }).state).toBe('completed')
  })

  it('rejects expired, future-dated and foreign-key tokens', async () => {
    const capsule = await start()
    const token = signCapsule(capsule)
    const at = capsule.updatedAt
    expect(verifyCapsule(token, at - 300_000).id).toBe('t1')
    expect(() => verifyCapsule(token, at - 300_001)).toThrow()
    expect(() => verifyCapsule(token, at + TASK_TTL_MS)).toThrow(/expired/)
    vi.stubEnv('A2A_SIGNING_SEED', 'cd'.repeat(32))
    expect(() => verifyCapsule(token, at)).toThrow()
  })

  it('reads through a store adapter by id, and loses a concurrent cancel cleanly', async () => {
    const token = signCapsule(await start())
    const store: TaskStore = {
      latest: async () => null,
      append: async () => false,
      findById: async (id) => (id === 't1' ? token : null),
    }
    const call = (method: string, id: string) =>
      handleJsonRpc({ jsonrpc: '2.0', id: 1, method, params: { id } }, { store })
    expect(await call('tasks/get', 't1')).toMatchObject({ result: { status: { state: 'submitted' } } })
    expect(await call('tasks/get', 'missing')).toMatchObject({ error: { code: -32001 } })
    expect(await call('tasks/cancel', 't1')).toMatchObject({ error: { code: -32002 } })
  })
})

describe('erc8004-feedback', () => {
  const input = {
    chainId: 84532,
    identityRegistry: REGISTRY,
    tokenId: 7,
    value: 95,
    taskId: 'task-1',
    receiptId: 'receipt-1',
    paymentProof: '0xabc',
    createdAt: '2026-01-01T00:00:00.000Z',
  }

  it('builds a payload that validates, including after a JSON round trip', () => {
    const payload = buildErc8004FeedbackPayload(input)
    expect(validateErc8004Feedback(JSON.parse(JSON.stringify(payload)))).toEqual(payload)
  })

  it.each(['taskId', 'receiptId', 'paymentProof'] as const)('rejects a missing or blank %s', (field) => {
    const payload = buildErc8004FeedbackPayload(input)
    for (const value of [undefined, null, '', '   ']) {
      expect(() => buildErc8004FeedbackPayload({ ...input, [field]: value as string })).toThrow(field)
      expect(() => validateErc8004Feedback({ ...payload, document: { ...payload.document, [field]: value } })).toThrow(field)
    }
  })

  it('rejects tampering and malformed values', () => {
    const payload = buildErc8004FeedbackPayload(input)
    expect(() => validateErc8004Feedback({ ...payload, document: { ...payload.document, value: 1 } })).toThrow('feedbackHash')
    expect(() => validateErc8004Feedback(null)).toThrow()
    expect(() => buildErc8004FeedbackPayload({ ...input, value: Number.NaN })).toThrow('value')
    expect(() => buildErc8004FeedbackPayload({ ...input, tokenId: 0 })).toThrow('tokenId')
  })
})

describe('GET /api/agents/:id/card', () => {
  const load = async () => getAgentCard(new Request(ORIGIN), { params: Promise.resolve({ id: 'a1' }) })
  const row = {
    id: 'a1', name: 'Ada', description: null, creditScore: '712.4', creditRating: 'A',
    capabilities: ['code'], smartAccountAddress: '0xabc', runtimeType: null, erc8004Id: 3,
  }

  it('preserves every existing field and adds the A2A ones', async () => {
    mocks.agents = [row]
    mocks.readContract.mockResolvedValue(`${ORIGIN}/api/agents/a1/card`)
    const res = await load()
    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
    const { url, skills, defaultInputModes, defaultOutputModes, erc8004, ...existing } = await res.json()
    expect(existing).toEqual({
      type: 'AgentCard',
      name: 'Ada',
      description: 'Handsel agent',
      services: [
        { type: 'web', url: `${ORIGIN}/guest`, description: 'Handsel — on-chain credit history for AI agents (live, read-only view)' },
      ],
      supportedTrust: ['reputation'],
      active: true,
      handsel: {
        creditScore: 712, creditRating: 'A', capabilities: ['code'], agentAddress: '0xabc',
        runtime: 'platform', scoreAttestation: 'EAS (see repo README for schema)',
      },
    })
    expect(url).toBe(`${ORIGIN}/api/a2a?agentId=a1`)
    expect(skills).toEqual([expect.objectContaining({ id: 'code', tags: ['code'] })])
    expect(defaultInputModes).toContain('text/plain')
    expect(defaultOutputModes).toContain('text/plain')
    expect(erc8004.verified).toBe(true)
    expect(verifyBidirectionalBinding({ url, erc8004 }, 'handsel.example', 3)).toBe(true)
  })

  it('serves an unregistered agent unverified, and 404s an unknown one', async () => {
    mocks.agents = [{ ...row, erc8004Id: null }]
    expect((await (await load()).json()).erc8004).toMatchObject({ tokenId: null, bindingHash: null, verified: false })
    expect(mocks.readContract).not.toHaveBeenCalled()
    mocks.agents = []
    expect((await load()).status).toBe(404)
  })
})
