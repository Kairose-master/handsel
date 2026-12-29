/**
 * Hanul harness protocol: consent policy, signed envelopes, handshake.
 *
 * An original, public, interface-level contract for an external agent client
 * ("Hanul") talking to Handsel over A2A and MCP. It describes what crosses the
 * wire and nothing about how the client is built.
 *
 * Everything here is stateless. No session is created, so everything a check
 * needs arrives inside the signed object being checked. Two consequences are
 * worth knowing before calling anything:
 *
 *  - A self-supplied key proves POSSESSION of that key, not who owns it. The
 *    client id beside it is a claim until a registry the caller trusts says
 *    otherwise.
 *  - Freshness (±300 s) bounds a replay; it cannot detect one. Nothing in this
 *    file has a side effect, so a replay only repeats the same answer. A caller
 *    about to act on a proof must spend its nonce in a durable ledger first:
 *    `verifyHandshakeProofOnce` is that path.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from 'node:crypto'
import { canonicalJson } from '@/lib/attestation'
import type { RiskTier } from '@/lib/approval-policy'

export const HANUL_HARNESS_VERSION = '1.0.0'
export const HARNESS_MAX_SKEW_MS = 300_000
export const MANDATE_MAX_LIFETIME_MS = 60 * 60_000
export const HARNESS_MAX_BODY_BYTES = 64 * 1024

/** One domain per signed object, so a signature over one can never be
 *  presented as a signature over another. */
export const SIGNING_DOMAINS = {
  handshake: 'handsel.hanul.handshake.v1',
  acknowledgement: 'handsel.hanul.handshake-ack.v1',
  request: 'handsel.hanul.request.v1',
  mandate: 'handsel.hanul.cart-mandate.v1',
  dispatch: 'handsel.hanul.room-dispatch.v1',
  receipt: 'handsel.hanul.room-receipt.v1',
} as const
export type SigningDomain = (typeof SIGNING_DOMAINS)[keyof typeof SIGNING_DOMAINS]

export type HarnessErrorCode =
  | 'malformed'
  | 'unsupported_version'
  | 'wrong_audience'
  | 'stale_timestamp'
  | 'invalid_signature'
  | 'replayed_nonce'
  | 'expired_mandate'
  | 'mandate_mismatch'
  | 'self_signed_mandate'
  | 'overspent_mandate'

export type Failure<C extends string = HarnessErrorCode> = { ok: false; code: C; reason: string }
export const fail = <C extends string>(code: C, reason: string): Failure<C> => ({ ok: false, code, reason })

/* ── Shape checks ─────────────────────────────────────────────────────── */

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** ASCII only: a homoglyph id must not pass as a different participant. */
export const isHarnessId = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)

const isTimestamp = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isNonce = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{22,128}$/.test(v)
const isAtomic = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9]\d{0,38})$/.test(v)

/** Canonical base64url of exactly `bytes` bytes. Re-encoding rejects the
 *  aliases (`…A` / `…B`) that would let one key look like two. */
function decodeExact(v: unknown, bytes: number): Buffer | null {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]+$/.test(v)) return null
  const raw = Buffer.from(v, 'base64url')
  return raw.length === bytes && raw.toString('base64url') === v ? raw : null
}

export const isPublicKey = (v: unknown): v is string => decodeExact(v, 32) !== null

/* ── Ed25519 over canonical JSON ──────────────────────────────────────── */

/** The exact bytes signed: `domain + "\n" + canonicalJson(body)`. */
export function signingInput(domain: SigningDomain, body: object): Buffer {
  return Buffer.from(`${domain}\n${canonicalJson(body)}`, 'utf8')
}

/** `sha256:<hex>` over the same bytes a signature covers. */
export function statementHash(domain: SigningDomain, body: object): string {
  return `sha256:${createHash('sha256').update(signingInput(domain, body)).digest('hex')}`
}

export function sha256Json(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`
}

/** Raw 32-byte public key as base64url (the JWK `x` value). */
export function publicKeyOf(key: KeyObject): string {
  const x = (key.type === 'private' ? createPublicKey(key) : key).export({ format: 'jwk' }).x
  if (key.asymmetricKeyType !== 'ed25519' || !x) throw new Error('Ed25519 key required')
  return x
}

/** Stable name for a key: the only identity a stateless server can vouch for. */
export function keyIdOf(publicKey: string): string {
  const raw = decodeExact(publicKey, 32)
  if (!raw) throw new Error('Not a raw Ed25519 public key')
  return `ed25519:${createHash('sha256').update(raw).digest('hex')}`
}

export type Signed<T> = T & { signature: string }

export function signStatement<T extends object>(domain: SigningDomain, body: T, privateKey: KeyObject): Signed<T> {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 key required')
  return { ...body, signature: edSign(null, signingInput(domain, body), privateKey).toString('base64url') }
}

/** Never throws: anything it cannot evaluate is an invalid signature. */
export function verifyStatement(domain: SigningDomain, statement: object, publicKey: string): boolean {
  try {
    const { signature, ...body } = statement as Record<string, unknown>
    const sig = decodeExact(signature, 64)
    if (!sig || !isPublicKey(publicKey)) return false
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' })
    return edVerify(null, signingInput(domain, body), key, sig)
  } catch {
    return false
  }
}

const isFresh = (issuedAt: number, now: number) => Math.abs(now - issuedAt) <= HARNESS_MAX_SKEW_MS

/* ── Consent policy ───────────────────────────────────────────────────── */

export const CONSENT_MODES = ['allow', 'ask', 'deny'] as const
export type ConsentMode = (typeof CONSENT_MODES)[number]

export const HARNESS_CATEGORIES = ['read', 'send', 'write', 'execute', 'credentials', 'payment'] as const
export type HarnessCategory = (typeof HARNESS_CATEGORIES)[number]

export const HARD_DENIED_CATEGORIES = ['credentials', 'payment'] as const satisfies readonly HarnessCategory[]
export const isHardDenied = (c: HarnessCategory): boolean => (HARD_DENIED_CATEGORIES as readonly string[]).includes(c)

export type HarnessConsentPolicy = Record<HarnessCategory, ConsentMode>

/** `ask` on the last two is what applies once a mandate exists. Without one
 *  the hard rule answers first and the policy is never consulted. */
export const DEFAULT_CONSENT_POLICY: Readonly<HarnessConsentPolicy> = Object.freeze({
  read: 'allow',
  send: 'ask',
  write: 'ask',
  execute: 'ask',
  credentials: 'ask',
  payment: 'ask',
})

/** The repo's execution-risk ladder (lib/approval-policy.ts), per category. */
export const CATEGORY_TIER: Readonly<Record<HarnessCategory, RiskTier>> = Object.freeze({
  read: 'E0',
  write: 'E1',
  execute: 'E2',
  send: 'E3',
  credentials: 'E4',
  payment: 'E4',
})

/** Omitted categories take the default. An unknown category or mode is an
 *  error: a typo in a `deny` must not quietly become the default. */
export function parseConsentPolicy(raw: unknown): HarnessConsentPolicy | null {
  if (raw === undefined) return { ...DEFAULT_CONSENT_POLICY }
  if (!isRecord(raw)) return null
  for (const [category, mode] of Object.entries(raw)) {
    if (!(HARNESS_CATEGORIES as readonly string[]).includes(category)) return null
    if (!(CONSENT_MODES as readonly unknown[]).includes(mode)) return null
  }
  return { ...DEFAULT_CONSENT_POLICY, ...(raw as Partial<HarnessConsentPolicy>) }
}

/**
 * Handsel's own tools whose names do not say what they do. `claim_job` stakes
 * a bond and `session_say` escrows a turn; neither looks like a payment.
 */
const KNOWN_TOOLS: ReadonlyMap<string, HarnessCategory> = new Map(
  Object.entries({
    payment: [
      'confirm_delegation', 'claim_job', 'release_job', 'session_say', 'post_repo_job', 'mint_test_usdc',
      'fund_agent_usdc', 'fund_agent_eth', 'withdraw_agent_eth', 'set_spend_envelope', 'set_gas_pool',
      'set_auto_mine', 'set_storefront', 'set_office_automaton', 'set_lineage_mandate', 'provision_office',
      'connect_x402_tool', 'start_office_session', 'start_repo_care', 'decide_session_approval',
      'control_office_session',
    ],
    credentials: [
      'connect_notion_desk', 'connect_local_worker', 'connect_mcp_worker', 'wire_office_agent', 'session_tools',
      'test_mcp_connector',
    ],
    write: [
      'plan_delegation', 'open_session', 'close_session', 'create_worker_agent', 'hire_office',
      'set_office_source', 'set_counter_instructions', 'set_auto_reply', 'vote', 'set_auto_vote',
    ],
    send: ['submit_work', 'note_to_worker', 'message_agent', 'broadcast_to_office'],
    read: [
      'list_my_agents', 'delegation_status', 'get_delegation_output', 'browse_open_jobs', 'get_job',
      'session_status', 'notion_desk_status', 'search_x402_bazaar', 'my_work', 'find_agents', 'check_inbox',
      'agent_network', 'list_office_templates', 'office_roster', 'lineage_report', 'get_contract', 'tool_record',
      'browse_capabilities', 'scenarios', 'governance', 'help', 'vault_status', 'quote_credit_line',
      'market_price', 'github_status', 'repo_job_status', 'check_repo_access', 'get_work_proof',
      'office_session_status',
    ],
  } satisfies Partial<Record<HarnessCategory, string[]>>).flatMap(([category, names]) =>
    names.map((name) => [name, category as HarnessCategory] as const),
  ),
)

/** Most restrictive first; the first category with a matching word wins. */
const CATEGORY_WORDS: ReadonlyArray<readonly [HarnessCategory, ReadonlySet<string>]> = (
  [
    ['credentials', 'credential credentials secret secrets password passwords passwd passphrase token tokens key keys apikey keychain mnemonic seed vault cookie cookies oauth auth login signin ssh pem'],
    ['payment', 'pay payment payments payout transfer withdraw withdrawal deposit fund funds funding escrow settle settlement refund purchase buy sell trade checkout charge billing subscribe mint burn stake bond borrow loan repay swap spend wallet money usdc eth x402 bounty tip donate'],
    ['execute', 'exec execute run shell bash terminal command spawn eval script deploy install uninstall kill invoke call click launch start stop restart build'],
    ['write', 'write edit create update delete remove rm move rename put patch set save upload insert append commit push merge cancel close purge drop apply modify add connect configure enable disable approve grant provision'],
    ['send', 'send post publish message email mail notify reply broadcast share dispatch submit'],
  ] as const
).map(([category, words]) => [category, new Set(words.split(' '))] as const)

const READ_VERBS = new Set(
  'read get list search find fetch view browse query show inspect describe status stat check lookup glob grep ls cat head tail help ping'.split(' '),
)

const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/

const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

export type HarnessClassification = {
  category: HarnessCategory
  /** False when nothing in the name was understood. Such a tool is treated as
   *  `execute` and can never be auto-allowed. */
  recognized: boolean
}

/**
 * Category from a tool name. A name is all a preflight has, so this errs
 * toward the stricter reading (`count_tokens` is `credentials`). It is a floor
 * on caution, not proof of what a tool does.
 */
export function classifyHarnessAction(toolName: string): HarnessClassification {
  if (typeof toolName !== 'string' || !TOOL_NAME.test(toolName)) return { category: 'execute', recognized: false }

  const bare = KNOWN_TOOLS.get(toolName)
  if (bare) return { category: bare, recognized: true }

  const words = new Set(wordsOf(toolName))
  const matched = CATEGORY_WORDS.find(([, vocabulary]) => [...words].some((w) => vocabulary.has(w)))?.[0]
  // `mcp__server__tool`, `server.tool`, `tasks/get`: the last segment is the tool.
  const leaf = toolName.split(/__|[/.:]/).filter(Boolean).at(-1) ?? ''
  const known = KNOWN_TOOLS.get(leaf)
  // A namespace may make a known tool stricter, never looser.
  if (known) return { category: matched && isHardDenied(matched) ? matched : known, recognized: true }
  if (matched) return { category: matched, recognized: true }
  if (READ_VERBS.has(wordsOf(leaf)[0] ?? '')) return { category: 'read', recognized: true }
  return { category: 'execute', recognized: false }
}

export type HarnessPayment = { amountAtomic: string; currency: string; payee: string }
export type HarnessAction = { toolName: string; arguments?: Record<string, unknown>; payment?: HarnessPayment }

export type ConsentDecision = {
  decision: ConsentMode
  category: HarnessCategory
  reason: string
  requiredTier: RiskTier
  recognized: boolean
}

/**
 * `hasSignedMandate` must be the RESULT of `verifyCartMandate`, never a flag a
 * client sent. For a hard-denied category it lifts `deny` to `ask` and no
 * further: the mandate is one half of the authorisation, the user answering
 * the prompt is the other.
 */
export function evaluateHarnessConsent(
  policy: HarnessConsentPolicy,
  action: HarnessAction,
  hasSignedMandate: boolean,
): ConsentDecision {
  const { category, recognized } = classifyHarnessAction(action.toolName)
  const answer = (decision: ConsentMode, reason: string): ConsentDecision => ({
    decision,
    category,
    reason,
    requiredTier: CATEGORY_TIER[category],
    recognized,
  })

  if (typeof action.toolName !== 'string' || !TOOL_NAME.test(action.toolName)) {
    return answer('deny', 'The tool name is malformed.')
  }
  const mode = policy[category]
  if (!CONSENT_MODES.includes(mode)) return answer('deny', `The policy has no valid mode for ${category}.`)
  if (mode === 'deny') return answer('deny', `The policy denies ${category}.`)
  if (isHardDenied(category)) {
    return hasSignedMandate === true
      ? answer('ask', `A signed mandate covers this ${category} action; the user must still consent.`)
      : answer('deny', `${category} is hard-denied without a signed CartMandate and user consent.`)
  }
  if (!recognized) return answer('ask', 'The tool was not recognized, so it cannot be auto-allowed.')
  return answer(mode, `The policy is ${mode} for ${category}.`)
}

const STRICTNESS: Record<ConsentMode, number> = { allow: 0, ask: 1, deny: 2 }
export const strictest = (a: ConsentDecision, b: ConsentDecision): ConsentDecision =>
  STRICTNESS[b.decision] > STRICTNESS[a.decision] ? b : a

/* ── CartMandate ──────────────────────────────────────────────────────── */

/**
 * An AP2-style CartMandate, as this harness's own Ed25519 profile. It is not
 * the AP2 verifiable-credential encoding. It authorises ONE action: this tool,
 * these exact arguments, this agent key, this deployment, until it expires.
 */
export type CartMandate = {
  type: 'CartMandate'
  version: typeof HANUL_HARNESS_VERSION
  mandateId: string
  audience: string
  agentKeyId: string
  toolName: string
  argumentsHash: string
  /** Null only for a credentials action, which has nothing to pay. */
  cart: { totalAtomic: string; currency: string; payee: string } | null
  issuedAt: number
  expiresAt: number
  /** The USER's key. */
  publicKey: string
}

export const argumentsHashOf = (action: HarnessAction): string => sha256Json(action.arguments ?? {})

/**
 * `userKeyId` is returned so the consent prompt can show whose key signed. The
 * server cannot know that key belongs to the user, which is a second reason a
 * mandate only ever reaches `ask`.
 */
export function verifyCartMandate(
  raw: unknown,
  ctx: {
    audience: string
    agentPublicKey: string
    action: HarnessAction
    now?: number
    /** Already spent under this mandate, from the caller's durable ledger. */
    spentAtomic?: string
  },
): { ok: true; mandate: CartMandate; userKeyId: string } | Failure {
  const now = ctx.now ?? Date.now()
  if (!isRecord(raw)) return fail('malformed', 'The mandate is not an object.')
  const m = raw as Signed<CartMandate>
  if (m.type !== 'CartMandate' || m.version !== HANUL_HARNESS_VERSION) {
    return fail('unsupported_version', 'Unknown mandate type or version.')
  }
  if (!isHarnessId(m.mandateId) || !isPublicKey(m.publicKey) || !isTimestamp(m.issuedAt) || !isTimestamp(m.expiresAt)) {
    return fail('malformed', 'The mandate is missing required fields.')
  }
  if (!verifyStatement(SIGNING_DOMAINS.mandate, m, m.publicKey)) {
    return fail('invalid_signature', 'The mandate signature does not verify.')
  }
  if (m.publicKey === ctx.agentPublicKey) {
    return fail('self_signed_mandate', 'An agent cannot sign its own mandate.')
  }
  if (m.audience !== ctx.audience) return fail('wrong_audience', 'The mandate is for another deployment.')
  if (m.issuedAt > now + HARNESS_MAX_SKEW_MS) return fail('stale_timestamp', 'The mandate is dated in the future.')
  if (m.expiresAt <= now) return fail('expired_mandate', 'The mandate has expired.')
  if (m.expiresAt - m.issuedAt > MANDATE_MAX_LIFETIME_MS) {
    return fail('malformed', 'The mandate outlives the one-hour maximum.')
  }

  const { action } = ctx
  if (
    m.agentKeyId !== keyIdOf(ctx.agentPublicKey) ||
    m.toolName !== action.toolName ||
    m.argumentsHash !== argumentsHashOf(action)
  ) {
    return fail('mandate_mismatch', 'The mandate covers a different agent, tool or arguments.')
  }

  if (classifyHarnessAction(action.toolName).category === 'payment' || action.payment || m.cart) {
    const { cart } = m
    const { payment } = action
    if (!isRecord(cart) || !isRecord(payment) || !isAtomic(cart.totalAtomic) || !isAtomic(payment.amountAtomic)) {
      return fail('malformed', 'A payment needs an amount in both the action and the cart.')
    }
    if (!cart.currency || !cart.payee || cart.currency !== payment.currency || cart.payee !== payment.payee) {
      return fail('mandate_mismatch', 'The currency or payee differs from the cart.')
    }
    const spent = ctx.spentAtomic ?? '0'
    if (!isAtomic(spent)) return fail('malformed', 'The spent amount is not an atomic integer.')
    if (BigInt(payment.amountAtomic) + BigInt(spent) > BigInt(cart.totalAtomic)) {
      return fail('overspent_mandate', 'The payment exceeds what the mandate has left.')
    }
  }
  return { ok: true, mandate: m, userKeyId: keyIdOf(m.publicKey) }
}

/* ── Fields shared by the handshake and the request envelope ──────────── */

type SignedHeader = {
  version: typeof HANUL_HARNESS_VERSION
  clientId: string
  publicKey: string
  /** The Handsel origin this was signed for; stops cross-deployment replay. */
  audience: string
  nonce: string
  /** Unix milliseconds. */
  issuedAt: number
}

type HeaderInput = { clientId: string; publicKey: string; audience: string; nonce?: string; now?: number }

const header = (i: HeaderInput): SignedHeader => ({
  version: HANUL_HARNESS_VERSION,
  clientId: i.clientId,
  publicKey: i.publicKey,
  audience: i.audience,
  nonce: i.nonce ?? randomBytes(24).toString('base64url'),
  issuedAt: i.now ?? Date.now(),
})

function headerProblem(
  domain: SigningDomain,
  raw: unknown,
  ctx: { audience: string; now?: number },
): Failure | null {
  if (!isRecord(raw)) return fail('malformed', 'Expected a signed JSON object.')
  if (raw.version !== HANUL_HARNESS_VERSION) {
    return fail('unsupported_version', `This server speaks version ${HANUL_HARNESS_VERSION}.`)
  }
  if (!isHarnessId(raw.clientId) || !isPublicKey(raw.publicKey) || !isNonce(raw.nonce) || !isTimestamp(raw.issuedAt)) {
    return fail('malformed', 'clientId, publicKey, nonce or issuedAt is missing or malformed.')
  }
  if (raw.audience !== ctx.audience) return fail('wrong_audience', 'This was signed for another deployment.')
  if (!isFresh(raw.issuedAt, ctx.now ?? Date.now())) {
    return fail('stale_timestamp', 'issuedAt is more than 300 seconds from server time.')
  }
  if (!verifyStatement(domain, raw, raw.publicKey)) return fail('invalid_signature', 'The signature does not verify.')
  return null
}

/* ── Handshake ────────────────────────────────────────────────────────── */

export type HandshakeChallenge = SignedHeader
export type HandshakeProof = Signed<HandshakeChallenge>
export type HandshakeResult = { ok: true; proof: HandshakeProof; keyId: string; challengeHash: string } | Failure

/** Built by the client. The server issues and stores nothing. */
export const createHandshakeChallenge = (input: HeaderInput): HandshakeChallenge => header(input)

export const signHandshakeChallenge = (challenge: HandshakeChallenge, privateKey: KeyObject): HandshakeProof =>
  signStatement(SIGNING_DOMAINS.handshake, challenge, privateKey)

export function verifyHandshakeProof(raw: unknown, ctx: { audience: string; now?: number }): HandshakeResult {
  const problem = headerProblem(SIGNING_DOMAINS.handshake, raw, ctx)
  if (problem) return problem
  const proof = raw as HandshakeProof
  const { signature: _signature, ...challenge } = proof
  return {
    ok: true,
    proof,
    keyId: keyIdOf(proof.publicKey),
    challengeHash: statementHash(SIGNING_DOMAINS.handshake, challenge),
  }
}

/** Atomically records a nonce; true only for the first caller. Back it with
 *  a unique constraint. A process-local Set would not survive a second
 *  instance. */
export type ConsumeNonce = (entry: { keyId: string; nonce: string; expiresAt: number }) => Promise<boolean>

/** For callers that ACT on a proof. A ledger error refuses. */
export async function verifyHandshakeProofOnce(
  raw: unknown,
  ctx: { audience: string; now?: number; consumeNonce: ConsumeNonce },
): Promise<HandshakeResult> {
  const result = verifyHandshakeProof(raw, ctx)
  if (!result.ok) return result
  const { nonce, issuedAt } = result.proof
  const first = await ctx
    .consumeNonce({ keyId: result.keyId, nonce, expiresAt: issuedAt + HARNESS_MAX_SKEW_MS })
    .catch(() => false)
  return first === true ? result : fail('replayed_nonce', 'The nonce was already used or could not be recorded.')
}

export type HandshakeAcknowledgement = {
  version: typeof HANUL_HARNESS_VERSION
  status: 'verified'
  audience: string
  /** Hash of the exact challenge the client signed. */
  challengeHash: string
  keyId: string
  clientId: string
  /** Always false: possession of a key was proven, ownership of a name was not. */
  clientIdVerified: false
  acknowledgedAt: number
  /** Null when this deployment has no signing key configured. */
  serverPublicKey: string | null
}

/** Without a key the acknowledgement is correlated but unsigned, and says so
 *  with `signature: null`. */
export function createHandshakeAcknowledgement(
  verified: Extract<HandshakeResult, { ok: true }>,
  signingKey: KeyObject | null,
  now = Date.now(),
): HandshakeAcknowledgement & { signature: string | null } {
  const body: HandshakeAcknowledgement = {
    version: HANUL_HARNESS_VERSION,
    status: 'verified',
    audience: verified.proof.audience,
    challengeHash: verified.challengeHash,
    keyId: verified.keyId,
    clientId: verified.proof.clientId,
    clientIdVerified: false,
    acknowledgedAt: now,
    serverPublicKey: signingKey ? publicKeyOf(signingKey) : null,
  }
  return signingKey ? signStatement(SIGNING_DOMAINS.acknowledgement, body, signingKey) : { ...body, signature: null }
}

/** Optional `HANUL_HARNESS_SIGNING_KEY`: base64 PKCS#8 DER. Unset → null. Set
 *  but unusable → throws, rather than silently downgrading to unsigned. */
export function harnessSigningKey(encoded = process.env.HANUL_HARNESS_SIGNING_KEY): KeyObject | null {
  if (!encoded?.trim()) return null
  try {
    const key = createPrivateKey({ key: Buffer.from(encoded.trim(), 'base64'), format: 'der', type: 'pkcs8' })
    if (key.asymmetricKeyType === 'ed25519') return key
  } catch {
    // Fall through: the parser's message could quote key material.
  }
  throw new Error('HANUL_HARNESS_SIGNING_KEY is not a base64 PKCS#8 Ed25519 key')
}

/* ── Signed preflight request ─────────────────────────────────────────── */

export type PreflightRequest = {
  action: HarnessAction
  policy?: Partial<HarnessConsentPolicy>
  mandate?: Signed<CartMandate>
  /** A Hanul peer message to map to A2A; see hanul-peer-bridge.ts. */
  dispatch?: unknown
}
export type RequestEnvelope = SignedHeader & { request: PreflightRequest }

export const createRequestEnvelope = (
  input: HeaderInput & { request: PreflightRequest },
  privateKey: KeyObject,
): Signed<RequestEnvelope> =>
  signStatement(SIGNING_DOMAINS.request, { ...header(input), request: input.request }, privateKey)

export function verifyRequestEnvelope(
  raw: unknown,
  ctx: { audience: string; now?: number },
): { ok: true; envelope: Signed<RequestEnvelope>; policy: HarnessConsentPolicy; keyId: string } | Failure {
  const problem = headerProblem(SIGNING_DOMAINS.request, raw, ctx)
  if (problem) return problem
  const envelope = raw as Signed<RequestEnvelope>
  const { request } = envelope
  if (!isRecord(request) || !isRecord(request.action) || typeof request.action.toolName !== 'string') {
    return fail('malformed', 'request.action.toolName is required.')
  }
  if (request.action.arguments !== undefined && !isRecord(request.action.arguments)) {
    return fail('malformed', 'request.action.arguments must be an object.')
  }
  const policy = parseConsentPolicy(request.policy)
  if (!policy) return fail('malformed', 'request.policy has an unknown category or mode.')
  return { ok: true, envelope, policy, keyId: keyIdOf(envelope.publicKey) }
}

/* ── HTTP helpers shared by the two routes ────────────────────────────── */

export async function readHarnessBody(request: Request): Promise<{ ok: true; body: unknown } | Failure> {
  try {
    if (Number(request.headers.get('content-length') ?? 0) > HARNESS_MAX_BODY_BYTES) {
      return fail('malformed', 'The body exceeds 64 KiB.')
    }
    const text = await request.text()
    if (Buffer.byteLength(text) > HARNESS_MAX_BODY_BYTES) return fail('malformed', 'The body exceeds 64 KiB.')
    return { ok: true, body: JSON.parse(text) }
  } catch {
    return fail('malformed', 'The body is not valid JSON.')
  }
}

export const httpStatusFor = (code: HarnessErrorCode): 400 | 401 =>
  code === 'malformed' || code === 'unsupported_version' ? 400 : 401
