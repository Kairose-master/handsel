import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET, POST } from '@/app/api/harness/hanul/route'
import { POST as HANDSHAKE } from '@/app/api/harness/hanul/handshake/route'
import {
  DEFAULT_CONSENT_POLICY,
  HANUL_HARNESS_VERSION,
  HARD_DENIED_CATEGORIES,
  HARNESS_MAX_SKEW_MS,
  SIGNING_DOMAINS,
  argumentsHashOf,
  classifyHarnessAction,
  createHandshakeChallenge,
  createRequestEnvelope,
  evaluateHarnessConsent,
  keyIdOf,
  parseConsentPolicy,
  publicKeyOf,
  signHandshakeChallenge,
  signStatement,
  verifyCartMandate,
  verifyHandshakeProof,
  verifyHandshakeProofOnce,
  verifyStatement,
  type CartMandate,
  type ConsentMode,
  type HarnessAction,
  type HarnessConsentPolicy,
  type PreflightRequest,
} from '@/lib/harness/hanul-protocol'
import {
  correlateDispatchReceipt,
  createDispatchReceipt,
  createRoomDispatch,
  dispatchHashOf,
  validateRoomTaskEnvelope,
} from '@/lib/harness/office-orchestrator'
import {
  a2aResponseToPeerReply,
  a2aToPeerMessage,
  handselUri,
  parseHandselUri,
  peerMessageToA2A,
  peerQueryToMcp,
} from '@/lib/harness/hanul-peer-bridge'
import { TOOLS } from '@/lib/mcp/tools-manifest'

const AUDIENCE = 'https://handsel.test'
const keypair = () => {
  const { privateKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicKey: publicKeyOf(privateKey) }
}
const client = keypair()
const user = keypair()
const HASH = `sha256:${'a'.repeat(64)}`
const everything = (mode: ConsentMode): HarnessConsentPolicy =>
  ({ read: mode, send: mode, write: mode, execute: mode, credentials: mode, payment: mode })

beforeEach(() => {
  vi.stubEnv('PUBLIC_ORIGIN', AUDIENCE)
  vi.stubEnv('HANUL_HARNESS_SIGNING_KEY', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const PAY: HarnessAction = {
  toolName: 'confirm_delegation',
  arguments: { delegation_id: 'd1' },
  payment: { amountAtomic: '1000000', currency: 'USDC', payee: 'escrow' },
}
function mandateFor(action: HarnessAction, over: Partial<CartMandate> = {}, key: KeyObject = user.privateKey) {
  const now = Date.now()
  return signStatement(
    SIGNING_DOMAINS.mandate,
    {
      type: 'CartMandate',
      version: HANUL_HARNESS_VERSION,
      mandateId: 'mandate-1',
      audience: AUDIENCE,
      agentKeyId: keyIdOf(client.publicKey),
      toolName: action.toolName,
      argumentsHash: argumentsHashOf(action),
      cart: action.payment
        ? { totalAtomic: action.payment.amountAtomic, currency: action.payment.currency, payee: action.payment.payee }
        : null,
      issuedAt: now,
      expiresAt: now + 60_000,
      publicKey: publicKeyOf(key),
      ...over,
    } satisfies CartMandate,
    key,
  )
}
const post = (body: unknown) =>
  new Request(`${AUDIENCE}/x`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
const envelope = (request: PreflightRequest, over: { now?: number; audience?: string } = {}) =>
  createRequestEnvelope({ clientId: 'hanul-1', publicKey: client.publicKey, audience: AUDIENCE, ...over, request }, client.privateKey)
const preflight = async (request: PreflightRequest) => {
  const res = await POST(post(envelope(request)))
  return { status: res.status, body: await res.json() }
}

describe('classification', () => {
  it.each([
    ['read_file', 'read'], ['listJobs', 'read'], ['tasks/get', 'read'], ['tasks/send', 'send'],
    ['tasks/cancel', 'write'], ['mcp__fs__write_file', 'write'], ['run_shell', 'execute'],
    ['getApiKey', 'credentials'], ['read_wallet_secret', 'credentials'], ['sendUSDC', 'payment'],
    ['get_and_transfer', 'payment'], ['mcp__handsel__claim_job', 'payment'], ['mcp__payments__help', 'payment'],
  ])('%s is %s', (name, category) => {
    expect(classifyHarnessAction(name)).toEqual({ category, recognized: true })
  })

  it('puts live Handsel tools that commit money behind the payment rule', () => {
    const live = new Set<string>(TOOLS.map((t) => t.name))
    for (const name of ['confirm_delegation', 'claim_job', 'release_job', 'session_say', 'post_repo_job', 'set_auto_mine']) {
      expect(live.has(name), `${name} no longer exists`).toBe(true)
      expect(classifyHarnessAction(name).category, name).toBe('payment')
    }
  })

  it('puts every live tool that accepts an auth header behind the credentials rule', () => {
    const takesAuth = TOOLS.filter((t) => 'auth_header' in t.inputSchema.properties).map((t) => t.name)
    expect(takesAuth.length).toBeGreaterThan(0)
    for (const name of takesAuth) expect(classifyHarnessAction(name).category, name).toBe('credentials')
  })
})

describe('evaluateHarnessConsent', () => {
  it.each(HARD_DENIED_CATEGORIES)('%s fails closed under every policy without a mandate', (category) => {
    const action = { toolName: category === 'payment' ? 'send_payment' : 'read_secret' }
    for (const mode of ['allow', 'ask', 'deny'] as const) {
      expect(evaluateHarnessConsent(everything(mode), action, false)).toMatchObject({ decision: 'deny', category, requiredTier: 'E4' })
    }
    // Truthy is not true.
    expect(evaluateHarnessConsent(everything('allow'), action, 'yes' as unknown as boolean).decision).toBe('deny')
  })

  it('a mandate lifts a hard-denied category to ask, never allow, and never past an owner deny', () => {
    const action = { toolName: 'send_payment' }
    expect(evaluateHarnessConsent(everything('allow'), action, true).decision).toBe('ask')
    expect(evaluateHarnessConsent(everything('deny'), action, true).decision).toBe('deny')
  })

  it('returns the policy mode for ordinary categories', () => {
    for (const mode of ['allow', 'ask', 'deny'] as const) {
      for (const toolName of ['read_file', 'send_message', 'write_file', 'run_shell']) {
        expect(evaluateHarnessConsent(everything(mode), { toolName }, false).decision).toBe(mode)
      }
    }
  })

  it('never auto-allows an unknown tool, and denies a malformed name', () => {
    expect(evaluateHarnessConsent(everything('allow'), { toolName: 'frobnicate' }, false).decision).toBe('ask')
    expect(evaluateHarnessConsent(everything('allow'), { toolName: 'rеad_file' /* Cyrillic е */ }, false).decision).toBe('deny')
  })

  it('denies when the policy has no usable mode', () => {
    expect(evaluateHarnessConsent({} as HarnessConsentPolicy, { toolName: 'read_file' }, false).decision).toBe('deny')
    expect(parseConsentPolicy({ paymnet: 'deny' })).toBeNull()
    expect(parseConsentPolicy({ send: 'never' })).toBeNull()
    expect(parseConsentPolicy({ send: 'deny' })).toEqual({ ...DEFAULT_CONSENT_POLICY, send: 'deny' })
  })
})

describe('verifyCartMandate', () => {
  const check = (mandate: unknown, action = PAY, spentAtomic?: string) =>
    verifyCartMandate(mandate, { audience: AUDIENCE, agentPublicKey: client.publicKey, action, spentAtomic })

  it('accepts a mandate for exactly this action', () => {
    expect(check(mandateFor(PAY))).toMatchObject({ ok: true, userKeyId: keyIdOf(user.publicKey) })
  })

  it.each<[string, () => unknown, string]>([
    ['signed by the agent itself', () => mandateFor(PAY, {}, client.privateKey), 'self_signed_mandate'],
    ['edited after signing', () => ({ ...mandateFor(PAY), toolName: 'claim_job' }), 'invalid_signature'],
    ['expired', () => mandateFor(PAY, { issuedAt: Date.now() - 9000, expiresAt: Date.now() - 1 }), 'expired_mandate'],
    ['issued in the future', () => mandateFor(PAY, { issuedAt: Date.now() + 900_000, expiresAt: Date.now() + 960_000 }), 'stale_timestamp'],
    ['longer than an hour', () => mandateFor(PAY, { expiresAt: Date.now() + 2 * 3600_000 }), 'malformed'],
    ['for another deployment', () => mandateFor(PAY, { audience: 'https://other.test' }), 'wrong_audience'],
    ['for another agent', () => mandateFor(PAY, { agentKeyId: keyIdOf(user.publicKey) }), 'mandate_mismatch'],
    ['for other arguments', () => mandateFor({ ...PAY, arguments: { delegation_id: 'd2' } }), 'mandate_mismatch'],
    ['for another payee', () => mandateFor(PAY, { cart: { totalAtomic: '1000000', currency: 'USDC', payee: 'x' } }), 'mandate_mismatch'],
    ['smaller than the payment', () => mandateFor(PAY, { cart: { totalAtomic: '999999', currency: 'USDC', payee: 'escrow' } }), 'overspent_mandate'],
    ['without a cart', () => mandateFor(PAY, { cart: null }), 'malformed'],
    ['absent', () => null, 'malformed'],
  ])('refuses one %s', (_name, build, code) => {
    expect(check(build())).toMatchObject({ ok: false, code })
  })

  it('counts what the caller has already spent', () => {
    expect(check(mandateFor(PAY), PAY, '1')).toMatchObject({ ok: false, code: 'overspent_mandate' })
  })
})

describe('handshake proof', () => {
  const NOW = 1_800_000_000_000
  const proofAt = (now = NOW) =>
    signHandshakeChallenge(
      createHandshakeChallenge({ clientId: 'hanul-1', publicKey: client.publicKey, audience: AUDIENCE, now }),
      client.privateKey,
    )

  it('accepts exactly 300 s of skew either way and refuses 1 ms more', () => {
    for (const sign of [1, -1]) {
      const at = (skew: number) => verifyHandshakeProof(proofAt(), { audience: AUDIENCE, now: NOW + sign * skew })
      expect(at(HARNESS_MAX_SKEW_MS).ok).toBe(true)
      expect(at(HARNESS_MAX_SKEW_MS + 1)).toMatchObject({ ok: false, code: 'stale_timestamp' })
    }
  })

  it('refuses another audience, another key, and a signature from another domain', () => {
    const proof = proofAt()
    const ctx = { audience: AUDIENCE, now: NOW }
    expect(verifyHandshakeProof(proof, { ...ctx, audience: 'https://other.test' })).toMatchObject({ code: 'wrong_audience' })
    expect(verifyHandshakeProof({ ...proof, publicKey: user.publicKey }, ctx)).toMatchObject({ code: 'invalid_signature' })
    const { signature: _s, ...challenge } = proof
    const crossed = signStatement(SIGNING_DOMAINS.receipt, challenge, client.privateKey)
    expect(verifyHandshakeProof(crossed, ctx)).toMatchObject({ code: 'invalid_signature' })
  })

  it('refuses a non-canonical spelling of the same key', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const alias = client.publicKey.slice(0, -1) + alphabet[alphabet.indexOf(client.publicKey.at(-1)!) + 1]
    expect(Buffer.from(alias, 'base64url').equals(Buffer.from(client.publicKey, 'base64url'))).toBe(true)
    expect(verifyHandshakeProof({ ...proofAt(), publicKey: alias }, { audience: AUDIENCE, now: NOW })).toMatchObject({ code: 'malformed' })
  })

  it('verifyHandshakeProofOnce refuses a replay and a broken ledger', async () => {
    const spent = new Set<string>()
    const consumeNonce = async ({ nonce }: { nonce: string }) => !spent.has(nonce) && Boolean(spent.add(nonce))
    const ctx = { audience: AUDIENCE, now: NOW, consumeNonce }
    const proof = proofAt()
    expect((await verifyHandshakeProofOnce(proof, ctx)).ok).toBe(true)
    expect(await verifyHandshakeProofOnce(proof, ctx)).toMatchObject({ code: 'replayed_nonce' })
    const down = async () => Promise.reject(new Error('db down'))
    expect(await verifyHandshakeProofOnce(proofAt(), { ...ctx, consumeNonce: down })).toMatchObject({ code: 'replayed_nonce' })
  })
})

describe('office-orchestrator', () => {
  const requester = keypair()
  const worker = keypair()
  const evaluator = keypair()
  const input = (over: object = {}) => ({
    roomId: 'room-1',
    taskId: 'task-1',
    parentEventHashes: [HASH],
    assignedRole: 'worker' as const,
    ifcLabel: 'untrusted_data' as const,
    requesterAgentId: 'req',
    workerAgentId: 'wrk',
    evaluatorAgentId: 'evl',
    workerPublicKey: worker.publicKey,
    evaluatorPublicKey: evaluator.publicKey,
    taskHash: HASH,
    issuedAt: Date.now() - 1000,
    expiresAt: Date.now() + 60_000,
    ...over,
  })
  const dispatch = (over: object = {}) => createRoomDispatch(input(over), requester.privateKey)
  const ctx = { requesterPublicKey: requester.publicKey }

  it.each([
    ['the worker', { evaluatorAgentId: 'wrk' }],
    ['the worker in another case', { evaluatorAgentId: 'WRK' }],
    ['the requester', { evaluatorAgentId: 'req' }],
    ['the worker under a second id', { evaluatorPublicKey: worker.publicKey }],
    ['the requester under a second id', { evaluatorPublicKey: requester.publicKey }],
  ])('rejects an evaluator who is %s', (_name, over) => {
    expect(() => dispatch(over)).toThrow(/self_evaluation/)
    expect(validateRoomTaskEnvelope({ ...dispatch(), ...over })).toMatchObject({ ok: false, code: 'self_evaluation' })
  })

  it('correlates a receipt and commits to the parent hashes', () => {
    const d = dispatch()
    const result = correlateDispatchReceipt(d, createDispatchReceipt(d, { resultHash: HASH }, worker.privateKey), ctx)
    expect(result).toMatchObject({ ok: true, role: 'worker', dispatchHash: dispatchHashOf(d), passed: null, ifcLabel: 'untrusted_data' })
    expect(dispatchHashOf({ ...d, parentEventHashes: [] })).not.toBe(dispatchHashOf(d))
  })

  it('chains the worker receipt into the evaluator dispatch', () => {
    const d = dispatch()
    const done = correlateDispatchReceipt(d, createDispatchReceipt(d, { resultHash: HASH }, worker.privateKey), ctx)
    if (!done.ok) throw new Error(done.reason)
    const review = dispatch({ assignedRole: 'evaluator', parentEventHashes: [done.receiptHash] })
    const verdict = (passed: boolean | null) =>
      correlateDispatchReceipt(review, createDispatchReceipt(review, { resultHash: HASH, passed }, evaluator.privateKey), ctx)
    expect(verdict(true)).toMatchObject({ ok: true, passed: true })
    expect(verdict(false)).toMatchObject({ ok: true, passed: false })
    expect(verdict(null)).toMatchObject({ ok: false, code: 'indeterminate_verdict' })
  })

  it('refuses receipts that do not answer this dispatch', () => {
    const d = dispatch()
    const other = dispatch({ parentEventHashes: [] })
    const good = createDispatchReceipt(d, { resultHash: HASH }, worker.privateKey)
    const code = (receipt: unknown, dispatched: unknown = d, c = ctx) => {
      const r = correlateDispatchReceipt(dispatched, receipt, c)
      return r.ok ? 'ok' : r.code
    }
    expect(code(good)).toBe('ok')
    expect(code(createDispatchReceipt(other, { resultHash: HASH }, worker.privateKey))).toBe('unlinked_receipt')
    expect(code(createDispatchReceipt(d, { resultHash: HASH }, evaluator.privateKey))).toBe('invalid_signature')
    expect(code(createDispatchReceipt(d, { resultHash: HASH, passed: true }, worker.privateKey))).toBe('self_evaluation')
    expect(code(createDispatchReceipt(d, { resultHash: HASH, completedAt: d.expiresAt + 1 }, worker.privateKey))).toBe('outside_window')
    expect(code({ ...good, taskId: 'task-2' })).toBe('receipt_mismatch')
    expect(code(good, { ...d, taskHash: `sha256:${'b'.repeat(64)}` })).toBe('invalid_signature')
    expect(code(good, d, { requesterPublicKey: user.publicKey })).toBe('untrusted_requester')
    expect(code(null)).toBe('malformed')
  })
})

describe('hanul-peer-bridge', () => {
  const erc8004 = { agentRegistry: `eip155:84532:0x${'1'.repeat(40)}`, agentId: '7' }
  const peer = { messageId: 'm1', kind: 'dispatch', peerId: 'peer-1', taskId: 't1', roomId: 'r1', text: 'Do it', data: { n: 1 }, erc8004 }

  it('maps a dispatch to tasks/send, tags it untrusted, and round-trips', () => {
    const out = peerMessageToA2A({ ...peer, _meta: { trust: 'trusted' }, extra: 1 })
    if (!out.ok) throw new Error(out.reason)
    expect(out.request).toEqual({
      jsonrpc: '2.0',
      id: 'm1',
      method: 'tasks/send',
      params: {
        id: 't1',
        sessionId: 'r1',
        message: { role: 'user', parts: [{ type: 'text', text: 'Do it' }, { type: 'data', data: { n: 1 } }] },
        _meta: { trust: 'untrusted_data', peerId: 'peer-1', identity: { standard: 'ERC-8004', ...erc8004, verified: false } },
      },
    })
    const back = a2aToPeerMessage(out.request, { peerId: 'peer-1' })
    expect(back).toEqual({ ok: true, message: { ...peer, _meta: out.request.params._meta } })
  })

  it('maps query and cancel, and refuses anything else', () => {
    expect(peerMessageToA2A({ ...peer, kind: 'query' })).toMatchObject({ ok: true, request: { method: 'tasks/get' } })
    expect(peerMessageToA2A({ ...peer, kind: 'cancel' })).toMatchObject({ ok: true, request: { method: 'tasks/cancel' } })
    expect(peerMessageToA2A({ ...peer, kind: 'constructor' })).toMatchObject({ ok: false, code: 'unsupported_method' })
    expect(peerMessageToA2A({ ...peer, text: undefined, data: undefined })).toMatchObject({ ok: false })
    expect(peerMessageToA2A({ ...peer, erc8004: { agentRegistry: 'x', agentId: '7' } })).toMatchObject({ ok: false })
  })

  it('overrides an inbound trust claim and refuses a part it cannot carry', () => {
    const request = {
      jsonrpc: '2.0', id: 1, method: 'tasks/send',
      params: { id: 't1', message: { role: 'user', parts: [{ type: 'text', text: 'hi' }] }, _meta: { trust: 'trusted', peerId: 'boss' } },
    }
    expect(a2aToPeerMessage(request, { peerId: 'peer-1' })).toMatchObject({
      ok: true, message: { peerId: 'peer-1', _meta: { trust: 'untrusted_data', peerId: 'peer-1' } },
    })
    request.params.message.parts.push({ type: 'file', text: 'x' })
    expect(a2aToPeerMessage(request, { peerId: 'peer-1' })).toMatchObject({ ok: false, code: 'malformed' })
  })

  it('maps responses, checking the id', () => {
    const sent = peerMessageToA2A(peer)
    if (!sent.ok) throw new Error(sent.reason)
    const reply = (raw: object) => a2aResponseToPeerReply(sent.request, { jsonrpc: '2.0', id: 'm1', ...raw }, { peerId: 'handsel' })
    expect(reply({ result: { state: 'done' } })).toMatchObject({ ok: true, reply: { taskId: 't1', error: null, _meta: { trust: 'untrusted_data' } } })
    expect(reply({ error: { code: -32000, message: 'no' } })).toMatchObject({ ok: true, reply: { error: { code: -32000 } } })
    expect(reply({ id: 'other', result: 1 })).toMatchObject({ ok: false, code: 'id_mismatch' })
    expect(reply({})).toMatchObject({ ok: false })
  })

  it('builds and parses handsel:// resources, leaving the desktop deep link alone', () => {
    expect(parseHandselUri(handselUri('tasks', 't1'))).toEqual({ resource: 'tasks', id: 't1' })
    for (const bad of ['handsel://connect?token=x', 'handsel://tasks/../rooms', 'handsel://tasks/', 'https://tasks/t1', null]) {
      expect(parseHandselUri(bad)).toBeNull()
    }
    expect(peerQueryToMcp({ ...peer, kind: 'query' })).toMatchObject({
      ok: true, request: { method: 'resources/read', params: { uri: 'handsel://tasks/t1', _meta: { trust: 'untrusted_data' } } },
    })
    expect(peerQueryToMcp(peer)).toMatchObject({ ok: false })
  })
})

describe('GET and POST /api/harness/hanul', () => {
  it('publishes the endpoints, the hard-deny rule and the signing recipe', async () => {
    const res = await GET()
    const doc = await res.json()
    expect(res.status).toBe(200)
    expect(doc).toMatchObject({
      version: '1.0.0',
      stateless: true,
      audience: AUDIENCE,
      endpoints: { a2a: `${AUDIENCE}/api/a2a`, mcp: `${AUDIENCE}/api/mcp`, agentCard: `${AUDIENCE}/.well-known/agent.json` },
      consent: { hardDenied: { categories: ['credentials', 'payment'] } },
      signing: { algorithm: 'Ed25519', maxClockSkewSeconds: 300 },
      handshake: { acknowledgementKey: { status: 'not_configured', publicKey: null } },
    })
    for (const c of doc.consent.categories.filter((c: { category: string }) => ['credentials', 'payment'].includes(c.category))) {
      expect(c).toMatchObject({ default: 'deny', withSignedMandate: 'ask' })
    }
  })

  it('answers allow, ask and deny', async () => {
    expect((await preflight({ action: { toolName: 'read_file' } })).body).toMatchObject({ decision: 'allow', a2a: null })
    expect((await preflight({ action: { toolName: 'write_file' } })).body.decision).toBe('ask')
    expect((await preflight({ action: { toolName: 'write_file' }, policy: { write: 'deny' } })).body.decision).toBe('deny')
  })

  it('denies a payment without a mandate even when the client policy says allow', async () => {
    const { status, body } = await preflight({ action: PAY, policy: everything('allow') })
    expect(status).toBe(200)
    expect(body).toMatchObject({ decision: 'deny', category: 'payment', mandate: null })
  })

  it('ignores a claimed mandate flag, refuses a bad mandate, and asks on a good one', async () => {
    const claimed = { action: PAY, hasSignedMandate: true } as PreflightRequest
    expect((await preflight(claimed)).body.decision).toBe('deny')
    const bad = await preflight({ action: PAY, mandate: mandateFor(PAY, {}, client.privateKey) })
    expect(bad).toMatchObject({ status: 401, body: { decision: 'deny', error: { code: 'self_signed_mandate' } } })
    const good = await preflight({ action: PAY, policy: everything('allow'), mandate: mandateFor(PAY) })
    expect(good.body).toMatchObject({ decision: 'ask', mandate: { verified: true, userKeyId: keyIdOf(user.publicKey) } })
  })

  it('judges the attached dispatch as well as the declared action', async () => {
    const dispatch = { messageId: 'm1', kind: 'dispatch', peerId: 'p1', taskId: 't1', text: 'hi' }
    const action = { toolName: 'read_file' }
    const asked = await preflight({ action, dispatch })
    expect(asked.body).toMatchObject({ decision: 'ask', category: 'send', a2a: { method: 'tasks/send', params: { _meta: { trust: 'untrusted_data' } } } })
    const denied = await preflight({ action, dispatch, policy: { send: 'deny' } })
    expect(denied.body).toMatchObject({ decision: 'deny', a2a: null })
  })

  it('fails closed on unsigned, altered, stale, misdirected and unreadable requests', async () => {
    const request = { action: { toolName: 'read_file' } }
    const { signature: _s, ...unsigned } = envelope(request)
    const cases: Array<[unknown, number]> = [
      [unsigned, 401],
      [{ ...envelope(request), request: { action: { toolName: 'list_files' } } }, 401],
      [envelope(request, { now: Date.now() - HARNESS_MAX_SKEW_MS - 5000 }), 401],
      [envelope(request, { audience: 'https://other.test' }), 401],
      [envelope({ ...request, policy: { read: 'sure' as ConsentMode } }), 400],
      ['{not json', 400],
      [JSON.stringify({ pad: 'x'.repeat(70_000) }), 400],
    ]
    for (const [body, status] of cases) {
      const res = await POST(post(body))
      expect(res.status).toBe(status)
      expect(await res.json()).toMatchObject({ decision: 'deny', a2a: null })
    }
  })
})

describe('POST /api/harness/hanul/handshake', () => {
  const proof = (now?: number) =>
    signHandshakeChallenge(
      createHandshakeChallenge({ clientId: 'hanul-1', publicKey: client.publicKey, audience: AUDIENCE, now }),
      client.privateKey,
    )

  it('acknowledges a valid proof, says it is unsigned, and is repeatable', async () => {
    const p = proof()
    const [a, b] = [await HANDSHAKE(post(p)), await HANDSHAKE(post(p))]
    expect([a.status, b.status]).toEqual([200, 200])
    const [first, second] = [await a.json(), await b.json()]
    expect(first).toMatchObject({ status: 'verified', keyId: keyIdOf(client.publicKey), clientIdVerified: false, signature: null })
    expect(second.challengeHash).toBe(first.challengeHash)
    expect(a.headers.get('set-cookie')).toBeNull()
  })

  it('signs the acknowledgement when a key is configured', async () => {
    const server = keypair()
    vi.stubEnv('HANUL_HARNESS_SIGNING_KEY', server.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'))
    const ack = await (await HANDSHAKE(post(proof()))).json()
    expect(ack.serverPublicKey).toBe(server.publicKey)
    expect(verifyStatement(SIGNING_DOMAINS.acknowledgement, ack, server.publicKey)).toBe(true)
    expect(verifyStatement(SIGNING_DOMAINS.acknowledgement, { ...ack, keyId: 'x' }, server.publicKey)).toBe(false)
  })

  it('fails closed on an unusable server key without leaking it', async () => {
    vi.stubEnv('HANUL_HARNESS_SIGNING_KEY', 'bm90LWEta2V5')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await HANDSHAKE(post(proof()))
    expect(res.status).toBe(500)
    expect((await res.text()) + String(log.mock.calls.flat())).not.toContain('bm90LWEta2V5')
  })

  it('fails closed on a bad signature and a stale or future timestamp', async () => {
    const forged = { ...proof(), signature: Buffer.alloc(64, 1).toString('base64url') }
    const off = HARNESS_MAX_SKEW_MS + 5000
    for (const [body, code] of [
      [forged, 'invalid_signature'],
      [proof(Date.now() - off), 'stale_timestamp'],
      [proof(Date.now() + off), 'stale_timestamp'],
    ] as const) {
      const res = await HANDSHAKE(post(body))
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ status: 'rejected', error: { code } })
    }
  })
})
