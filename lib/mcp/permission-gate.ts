/**
 * The check between "a connector asked for this tool" and "the tool runs".
 *
 * Request side — both travel in `params._meta` of a `tools/call`:
 *   envelope  a RequestEnvelope over the `arguments` object, with
 *             action = tool name and target = `<origin>/api/mcp`
 *   mandate   the IntentMandate that envelope names in `mandateId`
 *
 * Rollout. `MCP_STRICT_ENVELOPE=true` makes both mandatory for tier 2–3.
 * Unset, an unsigned call still runs on its OAuth token as before. Signed
 * material that IS presented is verified in either mode and at every tier, and
 * a failure refuses the call; it never falls back to "unsigned".
 *
 * Stateless: used nonces, revocation and mandate spend are rows in Postgres,
 * so any instance gives the same answer. The nonce is claimed and the spend
 * reserved BEFORE the tool runs. A crash in between therefore costs the caller
 * a nonce or some allowance; it cannot permit a second spend.
 *
 * Whose key? The caller is already an account (OAuth). A mandate counts only if
 * that account registered it — a `consent_mandates` row with the same id, key
 * and signature — and then the envelope must be signed by the mandate's
 * delegate. With no mandate there is no key to pin: the envelope proves
 * integrity and freshness, not identity, so it may only name the account.
 */
import { createPrivateKey, randomUUID } from 'node:crypto'
import { hashCanonical, isRecord, verifyEnvelope, type RequestEnvelope } from '@/lib/trust/envelope'
import { joinLabels, type TaintLabel } from '@/lib/trust/ifc'
import { verifyIntentMandate, type IntentMandate } from '@/lib/trust/mandates'
import { issueSignedReceipt, type ReceiptStatus, type SignedReceipt } from '@/lib/trust/receipts'
import { rpcError, toolText, withResultMeta } from './rpc'
import { detectSchemaDrift, toolPolicy, type ToolSchema, type ToolTier } from './tool-tiers'

// ── durable facts a signature cannot carry ─────────────────────────────────

export interface StoredMandate {
  issuerId: string
  mandateType: string
  publicKey: string
  signature: string
  revoked: boolean
  spentTodayMicroUsdc: number
}

type ReceiptOwner = { callerId: string; mandateId?: string }

export interface TrustStore {
  /** Atomic check-and-record. True when the nonce had already been used. */
  claimNonce(envelope: RequestEnvelope, owner: ReceiptOwner): Promise<boolean>
  findMandate(mandateId: string): Promise<StoredMandate | null>
  /** Atomically add to the mandate's spend. False if revoked meanwhile or over
   *  cap. `consent_mandates` records no date for its counter and nothing here
   *  resets it, so until something does, a "daily" cap acts as a lifetime cap:
   *  too strict, never too loose. */
  reserveSpend(mandateId: string, amountMicroUsdc: number, maxDailyMicroUsdc: number): Promise<boolean>
  saveReceipt(receipt: SignedReceipt, owner: ReceiptOwner): Promise<void>
}

/** `signed_receipts.nonce` is unique, which makes that table the nonce ledger.
 *  A claimed nonce is a row with an empty signature until its receipt lands. */
export const postgresTrustStore: TrustStore = {
  async claimNonce(e, owner) {
    const { db } = await import('@/lib/db')
    const { signedReceipt } = await import('@/lib/db/schema-trust')
    const claimed = await db
      .insert(signedReceipt)
      .values({
        receiptId: randomUUID(),
        requestId: e.requestId,
        target: e.target,
        action: e.action,
        reqHash: e.reqHash,
        nonce: e.nonce,
        resultHash: '',
        status: 'indeterminate',
        mandateId: owner.mandateId ?? null,
        callerId: owner.callerId,
        serverSignature: '',
        serverPublicKey: '',
        issuedAt: new Date(),
      })
      .onConflictDoNothing({ target: signedReceipt.nonce })
      .returning({ nonce: signedReceipt.nonce })
    return claimed.length === 0
  },

  async findMandate(mandateId) {
    const { db } = await import('@/lib/db')
    const { consentMandate } = await import('@/lib/db/schema-trust')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select().from(consentMandate).where(eq(consentMandate.id, mandateId))
    return row ? { ...row, revoked: row.revokedAt !== null } : null
  },

  async reserveSpend(mandateId, amount, maxDaily) {
    const { db } = await import('@/lib/db')
    const { consentMandate: m } = await import('@/lib/db/schema-trust')
    const { and, eq, isNull, sql } = await import('drizzle-orm')
    const reserved = await db
      .update(m)
      .set({ spentTodayMicroUsdc: sql`${m.spentTodayMicroUsdc} + ${amount}` })
      .where(and(eq(m.id, mandateId), isNull(m.revokedAt), sql`${m.spentTodayMicroUsdc} + ${amount} <= ${maxDaily}`))
      .returning({ id: m.id })
    return reserved.length === 1
  },

  async saveReceipt(r, owner) {
    const { db } = await import('@/lib/db')
    const { signedReceipt } = await import('@/lib/db/schema-trust')
    const { eq } = await import('drizzle-orm')
    const row = { ...r, issuedAt: new Date(r.issuedAt), mandateId: owner.mandateId ?? null, callerId: owner.callerId }
    // Only an empty claim can be filled in; a signed receipt is never rewritten.
    await db
      .insert(signedReceipt)
      .values(row)
      .onConflictDoUpdate({ target: signedReceipt.nonce, set: row, setWhere: eq(signedReceipt.serverSignature, '') })
  },
}

// ── how much would this call spend? ────────────────────────────────────────

const toMicro = (usd: number | null | undefined): number | null =>
  typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? Math.ceil(Math.round(usd * 1e8) / 100) : null

/**
 * Micro-USDC a call can commit, or null when that cannot be established —
 * which refuses it, because an unknown amount cannot be held to a cap.
 *
 * Tools granting standing authority (auto-mine, gas pool, automaton, …) commit
 * nothing now and count as 0: naming them in `scopeTools` is the consent, and
 * their later spends answer to their own budgets.
 */
export async function resolveToolSpend(tool: string, args: Record<string, unknown>, userId: string): Promise<number | null> {
  const postCost = async (usd: number) => toMicro(await (await import('@/lib/onchain/labor-v2')).postCostOf(usd))
  const jobBounty = async (jobId: unknown) => {
    const { readJobs } = await import('@/lib/onchain/labor')
    return (await readJobs({ maxAgeMs: 0 })).find((j) => j.id === Number(jobId))?.bounty ?? null
  }

  switch (tool) {
    case 'fund_agent_usdc': {
      if (args.amount_usdc === undefined) return null
      const { parseUsdcAmount } = await import('@/lib/agent-usdc-funding')
      return toMicro(parseUsdcAmount(String(args.amount_usdc)))
    }
    case 'fund_agent_eth':
    case 'withdraw_agent_eth': {
      if (args.amount_eth === undefined) return null
      const { parseEthAmount } = await import('@/lib/agent-eth-withdraw')
      const { weiToUsdForEnvelope } = await import('@/lib/spend-envelope-server')
      const wei = parseEthAmount(String(args.amount_eth))
      return wei === null ? null : toMicro(weiToUsdForEnvelope(wei))
    }
    case 'confirm_delegation': {
      const { db } = await import('@/lib/db')
      const { delegation } = await import('@/lib/db/schema')
      const { eq } = await import('drizzle-orm')
      const [row] = await db.select().from(delegation).where(eq(delegation.id, String(args.delegation_id ?? '')))
      if (!row || row.userId !== userId) return null
      let total = 0
      for (const { bountyUsd, onchainJobId } of row.subtasks as { bountyUsd: number; onchainJobId?: number }[]) {
        if (onchainJobId !== undefined) continue // already posted by an earlier, partial confirm
        const cost = await postCost(bountyUsd)
        if (cost === null) return null
        total += cost
      }
      return total
    }
    case 'session_say': {
      const { sessionView } = await import('@/lib/session-server')
      const view = await sessionView({ userId, sessionId: String(args.session_id ?? '') })
      return view ? postCost(view.session.turnPriceUsd) : null
    }
    case 'post_repo_job': {
      const bounty = Number(args.bounty_usd)
      // A rising price can climb to its ceiling with no further call.
      const ceiling = args.price_ceiling_usd === undefined ? bounty : Number(args.price_ceiling_usd)
      return bounty > 0 && ceiling > 0 ? postCost(Math.max(bounty, ceiling)) : null
    }
    case 'claim_job': {
      const { bondScheduleOf } = await import('@/lib/onchain/labor-v2')
      const { bondForBounty } = await import('@/lib/agent-bond')
      const [bounty, schedule] = await Promise.all([jobBounty(args.job_id), bondScheduleOf()])
      return bounty === null || !schedule ? null : toMicro(bondForBounty(bounty, schedule))
    }
    case 'release_job':
      return toMicro(await jobBounty(args.job_id))
    case 'decide_session_approval': {
      if (args.granted !== true) return 0
      const { readOfficeSession } = await import('@/lib/office-session-server')
      const session = await readOfficeSession(userId, String(args.session_id ?? ''))
      return toMicro(session?.state.approvals[String(args.approval_id ?? '')]?.amountUsd)
    }
    case 'start_office_session':
      return toMicro(Number(args.budget_usd))
    case 'start_repo_care':
      return args.budget_usd === undefined ? null : toMicro(Number(args.budget_usd))
    case 'control_office_session':
      return args.action === 'raise_budget' ? toMicro(Number(args.budget_usd)) : 0
    default:
      // Tier 3 means "moves funds": one missing above has an unknown cost, not none.
      return toolPolicy(tool)?.tier === 3 ? null : 0
  }
}

// ── the decision ───────────────────────────────────────────────────────────

export interface GateRequest {
  tool: ToolSchema
  args: Record<string, unknown>
  /** The authenticated account. */
  userId: string
  /** What an envelope must be addressed to: `<origin>/api/mcp`. */
  target: string
  /** Raw `params._meta`. */
  meta?: unknown
}

export interface GateOptions {
  /** Overrides `MCP_STRICT_ENVELOPE`. */
  strict?: boolean
  store?: TrustStore
  /** Overrides `HANDSEL_RECEIPT_SIGNING_KEY`. PKCS#8 PEM. */
  signingKey?: string
  resolveSpend?: typeof resolveToolSpend
  now?: number
}

export type GateDecision =
  | { allowed: true; tier: ToolTier; schemaHash: string; envelope?: RequestEnvelope; mandateId?: string }
  | { allowed: false; tier?: ToolTier; schemaHash?: string; code: string; reason: string }

export function strictEnvelopeRequired(): boolean {
  return process.env.MCP_STRICT_ENVELOPE?.trim().toLowerCase() === 'true'
}

export async function authorizeToolCall(req: GateRequest, options: GateOptions = {}): Promise<GateDecision> {
  const { tool, args, userId, target } = req
  const { store = postgresTrustStore, resolveSpend = resolveToolSpend, strict = strictEnvelopeRequired() } = options
  const now = options.now ?? Date.now()

  const policy = toolPolicy(tool.name)
  const base = policy ? { tier: policy.tier, schemaHash: policy.schemaHash } : {}
  const refuse = (code: string, reason: string): GateDecision => ({ allowed: false, ...base, code, reason })

  const drift = detectSchemaDrift(tool.name, tool)
  if (!policy || drift.drifted) return refuse('schema_drift', `this tool's definition is not the reviewed one (${drift.reason})`)
  const allow = { allowed: true as const, tier: policy.tier, schemaHash: policy.schemaHash }

  const meta = isRecord(req.meta) ? req.meta : {}
  // `null` counts as presented: it is refused as malformed, not ignored.
  const envelope = meta.envelope as RequestEnvelope | undefined
  const mandate = meta.mandate as IntentMandate | undefined
  const mustSign = strict && policy.tier >= 2

  if (envelope === undefined) {
    if (mandate !== undefined) return refuse('envelope_required', 'a mandate was presented without a signed request envelope')
    return mustSign ? refuse('envelope_required', 'a signed request envelope is required for this tool') : allow
  }
  if (!isRecord(envelope)) return refuse('malformed', 'envelope is not an object')
  if (mandate === undefined && (mustSign || envelope.mandateId !== undefined)) {
    return refuse('mandate_required', 'the spending mandate behind this envelope was not presented')
  }

  let spend: { mandate: IntentMandate; amount: number } | undefined
  if (mandate !== undefined) {
    if (!isRecord(mandate) || typeof mandate.mandateId !== 'string') return refuse('malformed', 'mandate is not a valid object')
    if (envelope.mandateId !== mandate.mandateId) return refuse('mandate_mismatch', 'the envelope names a different mandate')
    // One link of a chain says nothing about the parent's limits.
    if (mandate.parentMandateId !== undefined) return refuse('sub_delegation_unsupported', 'sub-delegated mandates are not accepted here yet')

    let row: StoredMandate | null
    let amount: number | null
    try {
      row = await store.findMandate(mandate.mandateId)
    } catch {
      return refuse('mandate_unknown', 'mandate status could not be read')
    }
    if (!row || row.mandateType !== 'intent' || row.issuerId !== userId || mandate.principalId !== userId || row.signature !== mandate.signature) {
      return refuse('mandate_unregistered', 'this account has not registered that mandate')
    }
    try {
      amount = await resolveSpend(tool.name, args, userId)
    } catch {
      amount = null
    }
    if (amount === null) return refuse('spend_unknown', 'the amount this call would spend could not be established; pass an explicit amount')

    const { revoked } = row
    const covered = await verifyIntentMandate(
      mandate,
      { action: tool.name, amountMicroUsdc: amount, spentTodayMicroUsdc: row.spentTodayMicroUsdc },
      { trustedPublicKeys: [row.publicKey], isRevoked: () => revoked, now },
    )
    if (!covered.valid) return refuse(covered.code, covered.reason)
    spend = { mandate, amount }
  }

  if (envelope.callerId !== (mandate ? mandate.delegateId : userId)) {
    return refuse('wrong_caller', 'the envelope names a different caller')
  }
  const mandateId = mandate?.mandateId
  const verified = await verifyEnvelope(envelope, args, {
    now,
    expectedTarget: target,
    expectedAction: tool.name,
    trustedPublicKeys: mandate ? [mandate.delegatePublicKey] : undefined,
    hasUsedNonce: () => store.claimNonce(envelope, { callerId: userId, mandateId }),
  })
  if (!verified.valid) return refuse(verified.code, verified.reason)

  if (spend) {
    let reserved: boolean
    try {
      reserved = await store.reserveSpend(spend.mandate.mandateId, spend.amount, spend.mandate.maxDailyMicroUsdc)
    } catch {
      return refuse('spend_not_reserved', 'the spend could not be recorded against the mandate')
    }
    if (reserved !== true) return refuse('over_daily_limit', 'the mandate was revoked or has no allowance left for this amount')
  }
  return { ...allow, envelope, mandateId }
}

// ── running a tool behind the gate ─────────────────────────────────────────

export interface ToolResponseMeta {
  /** Label of the content, for whoever feeds it to a model. */
  trust: TaintLabel
  tier?: ToolTier
  schemaHash?: string
  /** `resultHash` covers the JSON-RPC `result` without its `_meta`. */
  receipt?: SignedReceipt
  /** Set when the gate refused and the tool never ran. */
  refused?: string
}

function signingKeyFrom(options: GateOptions): string | undefined {
  const raw = options.signingKey ?? process.env.HANDSEL_RECEIPT_SIGNING_KEY
  return raw?.trim() ? raw.trim().replace(/\\n/g, '\n') : undefined
}

function isSigningKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === 'ed25519'
  } catch {
    return false
  }
}

/** Authorize, run, label, sign. `id` is the JSON-RPC id; `run` is called at
 *  most once, and only after every check has passed. */
export async function gateToolCall(
  id: unknown,
  req: GateRequest,
  run: () => Promise<Response>,
  options: GateOptions = {},
): Promise<Response> {
  const refused = (code: string, reason: string, d: Partial<Pick<ToolResponseMeta, 'tier' | 'schemaHash'>> = {}) =>
    withResultMeta(toolText(id, `Refused before running (${code}): ${reason}.`, true), {
      trust: 'trusted_system',
      tier: d.tier,
      schemaHash: d.schemaHash,
      refused: code,
    } satisfies ToolResponseMeta)

  // Before anything is claimed or spent: a key that cannot sign is a broken
  // deployment, and finding out after the money moved is too late.
  const key = signingKeyFrom(options)
  const wantsReceipt = key !== undefined && ((toolPolicy(req.tool.name)?.tier ?? 3) >= 2 || (isRecord(req.meta) && req.meta.envelope !== undefined))
  if (wantsReceipt && !isSigningKey(key)) return refused('receipt_key_invalid', 'the server receipt key is misconfigured')

  const decision = await authorizeToolCall(req, options)
  if (!decision.allowed) return refused(decision.code, decision.reason, decision)
  const { tier, schemaHash, envelope, mandateId } = decision

  // Unsigned calls get a receipt too; the server supplies the correlation ids.
  const correlation = envelope
    ? { requestId: envelope.requestId, reqHash: envelope.reqHash, nonce: envelope.nonce }
    : { requestId: randomUUID(), reqHash: hashCanonical(req.args), nonce: `server:${randomUUID()}` }

  const receiptFor = async (status: ReceiptStatus, result: unknown): Promise<SignedReceipt | undefined> => {
    if (!wantsReceipt) return undefined
    try {
      const receipt = issueSignedReceipt(
        { ...correlation, target: req.target, action: req.tool.name, status, result, issuedAt: options.now },
        key,
      )
      // The tool has run. Losing our copy must not hide its answer, and the
      // caller holds the signed one; the nonce is already claimed either way.
      await (options.store ?? postgresTrustStore)
        .saveReceipt(receipt, { callerId: req.userId, mandateId })
        .catch((e) => console.error('[mcp] receipt not stored:', e instanceof Error ? e.message : e))
      return receipt
    } catch (e) {
      console.error('[mcp] receipt not issued:', e instanceof Error ? e.message : e)
      return undefined
    }
  }

  let response: Response
  let body: { result?: Record<string, unknown>; error?: { message?: string } }
  try {
    response = await run()
    body = await response.clone().json()
  } catch (error) {
    await receiptFor('indeterminate', null)
    throw error
  }
  if (!isRecord(body.result)) {
    await receiptFor('indeterminate', body.error ?? null)
    return response
  }

  // A tool that reports an error may already have acted (confirm_delegation can
  // post two jobs of four), so a signed "failed" would invite a double spend.
  const errored = body.result.isError === true
  const status: ReceiptStatus = !errored ? 'completed' : tier >= 2 ? 'indeterminate' : 'failed'
  // Error text can quote an RPC node or a remote server.
  const output = toolPolicy(req.tool.name)?.output ?? 'untrusted_data'
  const trust = joinLabels(output, errored ? 'untrusted_data' : 'trusted_system')
  return withResultMeta(response, { trust, tier, schemaHash, receipt: await receiptFor(status, body.result) } satisfies ToolResponseMeta)
}

/** Find the tool, gate it, run it. An unknown name keeps its old answer. */
export async function callGatedTool(
  id: unknown,
  tools: readonly ToolSchema[],
  name: string,
  req: Omit<GateRequest, 'tool'>,
  run: () => Promise<Response>,
  options?: GateOptions,
): Promise<Response> {
  const tool = tools.find((t) => t.name === name)
  return tool ? gateToolCall(id, { ...req, tool }, run, options) : rpcError(id, -32602, `Unknown tool: ${name}`)
}
