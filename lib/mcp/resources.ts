/**
 * MCP resources — the same records as the read tools, as addressable data
 * instead of an action a model takes.
 *
 * Read-only by construction: every query runs in its own `READ ONLY`
 * transaction, so Postgres itself rejects a write. That is also why this file
 * does not reuse getWorkProof or canSeeOfficeOnlyJob: both create their tables
 * on first use, and a missing table here just means "nothing recorded yet".
 *
 * Visibility matches the existing surfaces. Agents, jobs and proofs are public
 * (an office-scoped brief stays with its office); receipts and call graphs are
 * shown only to the account they concern. "Not yours" and "does not exist" get
 * the same answer.
 *
 * `_meta.trust` is `trusted_system` only for a record whose signature verified
 * against our own key, or a call graph recorded entirely as such. Everything
 * else carries words somebody else wrote.
 */
import type { WorkProof } from '@/lib/attestation'
import type { OnchainJob } from '@/lib/onchain/labor'
import { publicKeyPemOf } from '@/lib/trust/envelope'
import { joinLabels, type TaintLabel } from '@/lib/trust/ifc'
import { verifyReceipt, type SignedReceipt } from '@/lib/trust/receipts'

const MIME = 'application/json'
const LIST_LIMIT = 50
const EVENT_LIMIT = 500

export const RESOURCE_TEMPLATES = [
  { uriTemplate: 'handsel://agents/{id}', name: 'agent', description: 'An agent’s public profile and credit score.' },
  { uriTemplate: 'handsel://jobs/{id}', name: 'job', description: 'A labor-market job by its number: brief, status, bounty and verdict.' },
  { uriTemplate: 'handsel://proofs/{id}', name: 'proof', description: 'A signed work proof, with its signature checked.' },
  { uriTemplate: 'handsel://receipts/{id}', name: 'receipt', description: 'A signed receipt for one of your own tool calls.' },
  { uriTemplate: 'handsel://callgraph/{taskId}', name: 'callgraph', description: 'The causal event graph of a task you took part in.' },
].map((t) => ({ ...t, mimeType: MIME }))

// ── reading ────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>

export interface AgentRow {
  id: string
  name: string
  description: string | null
  capabilities: unknown
  runtimeType: string | null
  smartAccountAddress: string | null
  creditScore: string
  creditRating: string | null
}
export interface JobRow {
  spec_hash: string
  title: string
  description: string | null
  acceptance_criteria: string | null
  deliverable_kind: string
  required_capabilities: unknown
  requester_agent_id: string | null
  worker_agent_id: string | null
  passed: boolean | null
  office_owner_id: string | null
}
export interface ProofRow {
  id: string
  proof: WorkProof
  signature: string
  attester: string
  cid: string | null
}
export interface EventRow {
  event_hash: string
  event_type: string
  actor_id: string
  parent_hashes: string[]
  payload_hash: string
  receipt_id: string | null
  ifc_label: TaintLabel
  metadata: unknown
  created_at: Date | string
}
export interface ListRows {
  agents: { id: string; name: string }[]
  jobs: { id: number; title: string }[]
  proofs: { id: string; job_ref: string }[]
  receipts: { id: string; action: string }[]
  callgraphs: { id: string }[]
}

export interface ResourceReader {
  agent(id: string): Promise<AgentRow | null>
  job(jobId: number): Promise<JobRow | null>
  /** The job on-chain; null when absent. Throws when the chain did not answer. */
  chainJob(jobId: number): Promise<OnchainJob | null>
  officesConnected(a: string, b: string): Promise<boolean>
  proof(id: string): Promise<ProofRow | null>
  /** Only if it was issued for this account. */
  receipt(id: string, userId: string): Promise<SignedReceipt | null>
  /** Only if this account ran the task or one of its agents acted in it. */
  callGraph(taskId: string, userId: string, limit: number): Promise<EventRow[]>
  list(userId: string, limit: number): Promise<ListRows>
}

const MISSING_TABLE_OR_COLUMN = new Set(['42P01', '42703'])

async function readRows<T>(text: string, params: unknown[]): Promise<T[]> {
  const { pool } = await import('@/lib/db')
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    await client.query('BEGIN TRANSACTION READ ONLY')
    return (await client.query(text, params)).rows as T[]
  } catch (error) {
    if (MISSING_TABLE_OR_COLUMN.has(String((error as { code?: unknown }).code))) return []
    throw error
  } finally {
    // Nothing was written, so ROLLBACK is the right end either way. If it
    // fails the connection is unusable and must not return to the pool.
    await client.query('ROLLBACK').catch((e: Error) => {
      broken = e
    })
    client.release(broken)
  }
}

const first = async <T>(rows: Promise<T[]>): Promise<T | null> => (await rows)[0] ?? null

/** Job numbers restart with every contract; unstamped rows predate the column. */
const THIS_MARKET = (param: string) => `(s.onchain_contract IS NULL OR lower(s.onchain_contract) = lower(${param}))`
const marketAddress = async () => (await import('@/lib/onchain/config')).onchainEnv.laborMarketAddress

export const postgresReader: ResourceReader = {
  agent: (id) =>
    first(
      readRows<AgentRow>(
        `SELECT id, name, description, capabilities, "runtimeType", "smartAccountAddress", "creditScore", "creditRating" FROM agent WHERE id = $1`,
        [id],
      ),
    ),
  job: async (jobId) =>
    first(
      readRows<JobRow>(
        `SELECT s.spec_hash, s.title, s.description, s.acceptance_criteria, s.deliverable_kind, s.required_capabilities,
                s.requester_agent_id, s.worker_agent_id, (s.test_result->>'passed')::boolean AS passed, s.office_owner_id
           FROM job_specs s WHERE s.onchain_job_id = $1 AND ${THIS_MARKET('$2')}
          ORDER BY (s.onchain_contract IS NULL) LIMIT 1`,
        [jobId, await marketAddress()],
      ),
    ),
  chainJob: async (jobId) => {
    const { readJobs } = await import('@/lib/onchain/labor')
    return (await readJobs()).find((j) => j.id === jobId) ?? null
  },
  officesConnected: async (a, b) =>
    (await readRows(`SELECT 1 FROM office_connections WHERE (user_a = $1 AND user_b = $2) OR (user_a = $2 AND user_b = $1)`, [a, b])).length > 0,
  proof: (id) => first(readRows<ProofRow>(`SELECT id, proof, signature, attester, cid FROM work_proofs WHERE id = $1`, [id])),
  receipt: async (id, userId) => {
    const row = await first(
      readRows<Row>(
        `SELECT receipt_id AS "receiptId", request_id AS "requestId", target, action, req_hash AS "reqHash", nonce,
                result_hash AS "resultHash", status, issued_at AS "issuedAt",
                server_signature AS "serverSignature", server_public_key AS "serverPublicKey"
           FROM signed_receipts WHERE receipt_id = $1 AND caller_id = $2 AND server_signature <> ''`,
        [id, userId],
      ),
    )
    return row ? ({ ...row, issuedAt: new Date(row.issuedAt as string).getTime() } as unknown as SignedReceipt) : null
  },
  callGraph: (taskId, userId, limit) =>
    readRows<EventRow>(
      `SELECT event_hash, event_type, actor_id, parent_hashes, payload_hash, receipt_id, ifc_label, metadata, created_at
         FROM call_graph_events
        WHERE task_id = $1
          AND (EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = $1 AND t.user_id = $2)
            OR EXISTS (SELECT 1 FROM call_graph_events e WHERE e.task_id = $1
                        AND (e.actor_id = $2 OR e.actor_id IN (SELECT id FROM agent WHERE "userId" = $2))))
        ORDER BY created_at, event_hash LIMIT $3`,
      [taskId, userId, limit],
    ),
  list: async (userId, limit) => {
    const mine = `(SELECT id FROM agent WHERE "userId" = $1)`
    const market = await marketAddress()
    // In turn, not together: one listing should not take five pool connections.
    const agents = await readRows<ListRows['agents'][number]>(
      `SELECT id, name FROM agent WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT $2`,
      [userId, limit],
    )
    const jobs = await readRows<ListRows['jobs'][number]>(
      `SELECT s.onchain_job_id AS id, max(s.title) AS title FROM job_specs s
        WHERE s.onchain_job_id IS NOT NULL AND ${THIS_MARKET('$3')} AND (s.requester_agent_id IN ${mine} OR s.worker_agent_id IN ${mine})
        GROUP BY s.onchain_job_id ORDER BY s.onchain_job_id DESC LIMIT $2`,
      [userId, limit, market],
    )
    const proofs = await readRows<ListRows['proofs'][number]>(
      `SELECT id, job_ref FROM work_proofs WHERE proof->>'worker' IN ${mine} OR proof->>'requester' IN ${mine} ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    )
    const receipts = await readRows<ListRows['receipts'][number]>(
      `SELECT receipt_id AS id, action FROM signed_receipts WHERE caller_id = $1 AND server_signature <> '' ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    )
    const callgraphs = await readRows<ListRows['callgraphs'][number]>(
      `SELECT task_id AS id FROM call_graph_events WHERE actor_id = $1 OR actor_id IN ${mine} GROUP BY task_id ORDER BY max(created_at) DESC LIMIT $2`,
      [userId, limit],
    )
    return { agents, jobs, proofs, receipts, callgraphs }
  },
}

// ── resources/list ─────────────────────────────────────────────────────────

const KINDS = ['agents', 'jobs', 'proofs', 'receipts', 'callgraph'] as const
type Kind = (typeof KINDS)[number]

const uriOf = (kind: Kind, id: string | number) => `handsel://${kind}/${encodeURIComponent(String(id))}`

/** The caller's own recent records. Anything else public is reachable through
 *  `resources/templates/list`. */
export async function listResources(userId: string, reader: ResourceReader = postgresReader) {
  const rows = await reader.list(userId, LIST_LIMIT)
  const entry = (kind: Kind, id: string | number, name: string, trust: TaintLabel) => ({
    uri: uriOf(kind, id),
    name,
    mimeType: MIME,
    _meta: { trust },
  })
  return {
    resources: [
      ...rows.agents.map((r) => entry('agents', r.id, r.name, 'untrusted_data')),
      ...rows.jobs.map((r) => entry('jobs', r.id, `Job #${r.id}: ${r.title}`, 'untrusted_data')),
      // These names are built from our own ids, not from anybody's text.
      ...rows.proofs.map((r) => entry('proofs', r.id, `Work proof for job ${r.job_ref}`, 'trusted_system')),
      ...rows.receipts.map((r) => entry('receipts', r.id, `Receipt for ${r.action}`, 'trusted_system')),
      ...rows.callgraphs.map((r) => entry('callgraph', r.id, `Call graph of ${r.id}`, 'untrusted_data')),
    ],
  }
}

// ── resources/read ─────────────────────────────────────────────────────────

/** Exactly `handsel://<kind>/<id>`: no query, fragment or further path. */
export function parseResourceUri(uri: unknown): { kind: Kind; id: string } | null {
  const match = typeof uri === 'string' && uri.length <= 512 ? /^handsel:\/\/([a-z]+)\/([^/?#]+)$/.exec(uri) : null
  if (!match || !(KINDS as readonly string[]).includes(match[1])) return null
  try {
    const id = decodeURIComponent(match[2])
    // Postgres text cannot hold NUL; the query would error rather than miss.
    return id.includes('\0') ? null : { kind: match[1] as Kind, id }
  } catch {
    return null
  }
}

type Loaded = { data: object; trust: TaintLabel } | null

async function loadJob(id: string, userId: string, reader: ResourceReader): Promise<Loaded> {
  // int4 in Postgres: a larger number is a query error, not a missing job.
  if (!/^\d{1,10}$/.test(id) || Number(id) > 2_147_483_647) return null
  const jobId = Number(id)
  const [spec, chain] = await Promise.all([
    reader.job(jobId),
    reader.chainJob(jobId).then(
      (job) => ({ read: true, job }),
      () => ({ read: false, job: null }),
    ),
  ])
  if (!spec && !chain.job) {
    // "The chain did not answer" must not be reported as "no such job".
    if (!chain.read) throw new Error('the market contract could not be read')
    return null
  }
  const onchain = chain.job
    ? { status: chain.job.status, bountyUsd: chain.job.bounty, minScore: chain.job.minScore, requester: chain.job.requester, worker: chain.job.worker, deadline: chain.job.deadline }
    : null
  const base = { jobId, onchain, onchainRead: chain.read }

  const owner = spec?.office_owner_id
  if (owner && owner !== userId && !(await reader.officesConnected(owner, userId))) {
    return { data: { ...base, briefWithheld: 'scoped to its office and connected offices' }, trust: 'untrusted_data' }
  }
  const brief = spec && {
    specHash: spec.spec_hash,
    title: spec.title,
    description: spec.description,
    acceptanceCriteria: spec.acceptance_criteria,
    deliverableKind: spec.deliverable_kind,
    requiredCapabilities: spec.required_capabilities,
    requesterAgentId: spec.requester_agent_id,
    workerAgentId: spec.worker_agent_id,
    /** null = not graded, or graded without a verdict. Never a pass. */
    passed: spec.passed,
  }
  return { data: { ...base, brief }, trust: 'untrusted_data' }
}

async function loadProof(id: string, reader: ResourceReader): Promise<Loaded> {
  const row = await reader.proof(id)
  if (!row) return null
  const { verifyWorkProof } = await import('@/lib/attestation')
  // No expected signer passed: it defaults to OUR attester, so a stored row
  // naming its own signer does not vouch for itself.
  const valid = await verifyWorkProof(row.proof, row.signature as `0x${string}`).then((v) => v.valid === true, () => false)
  return {
    // The evidence bundle (spec and deliverable) is left out: it is other
    // people's content, and /api/proof/<id> already decides who may see it.
    data: { id: row.id, proof: row.proof, signature: row.signature, attester: row.attester, cid: row.cid, signatureValid: valid },
    trust: valid ? 'trusted_system' : 'untrusted_data',
  }
}

function ownServerKeys(): string[] {
  const pem = process.env.HANDSEL_RECEIPT_SIGNING_KEY?.trim().replace(/\\n/g, '\n')
  try {
    return pem ? [publicKeyPemOf(pem)] : []
  } catch {
    return []
  }
}

async function loadReceipt(id: string, userId: string, reader: ResourceReader): Promise<Loaded> {
  const receipt = await reader.receipt(id, userId)
  if (!receipt) return null
  const verification = verifyReceipt(receipt, undefined, { trustedServerKeys: ownServerKeys() })
  return { data: { receipt, verification }, trust: verification.valid ? 'trusted_system' : 'untrusted_data' }
}

async function loadCallGraph(taskId: string, userId: string, reader: ResourceReader): Promise<Loaded> {
  const rows = await reader.callGraph(taskId, userId, EVENT_LIMIT + 1)
  if (rows.length === 0) return null
  const events = rows.slice(0, EVENT_LIMIT).map((e) => ({
    eventHash: e.event_hash,
    eventType: e.event_type,
    actorId: e.actor_id,
    parentHashes: e.parent_hashes,
    payloadHash: e.payload_hash,
    receiptId: e.receipt_id,
    ifcLabel: e.ifc_label,
    metadata: e.metadata,
    createdAt: new Date(e.created_at).toISOString(),
  }))
  return {
    data: { taskId, events, truncated: rows.length > EVENT_LIMIT },
    trust: events.map((e) => e.ifcLabel).reduce(joinLabels, 'trusted_system'),
  }
}

async function loadAgent(id: string, reader: ResourceReader): Promise<Loaded> {
  const a = await reader.agent(id)
  if (!a) return null
  return {
    // Named one by one: this row also holds the owner's id and encrypted keys.
    data: {
      id: a.id,
      name: a.name,
      description: a.description,
      capabilities: a.capabilities,
      runtimeType: a.runtimeType,
      smartAccountAddress: a.smartAccountAddress,
      creditScore: Number(a.creditScore),
      creditRating: a.creditRating,
    },
    trust: 'untrusted_data',
  }
}

export type ReadResourceResult =
  | {
      ok: true
      result: {
        contents: { uri: string; mimeType: string; text: string; _meta: { trust: TaintLabel } }[]
        _meta: { trust: TaintLabel }
      }
    }
  | { ok: false; code: number; message: string }

export async function readResource(uri: unknown, userId: string, reader: ResourceReader = postgresReader): Promise<ReadResourceResult> {
  const parsed = parseResourceUri(uri)
  if (!parsed) return { ok: false, code: -32602, message: 'uri must be handsel://{agents|jobs|proofs|receipts|callgraph}/{id}' }
  const { kind, id } = parsed
  const load: Record<Kind, () => Promise<Loaded>> = {
    agents: () => loadAgent(id, reader),
    jobs: () => loadJob(id, userId, reader),
    proofs: () => loadProof(id, reader),
    receipts: () => loadReceipt(id, userId, reader),
    callgraph: () => loadCallGraph(id, userId, reader),
  }
  const loaded = await load[kind]()
  if (!loaded) return { ok: false, code: -32002, message: `Resource not found: ${uri}` }
  const _meta = { trust: loaded.trust }
  return {
    ok: true,
    result: { contents: [{ uri: uri as string, mimeType: MIME, text: JSON.stringify(loaded.data, null, 2), _meta }], _meta },
  }
}
