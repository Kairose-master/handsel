/**
 * ERC-8004 ("Trustless Agents") integration — Phase B of
 * docs/erc8004-acp-benchmark.md.
 *
 * Handsel publishes into the standard's registries so its signals are
 * portable and composable outside this app:
 *  - Identity:   each agent registers ITSELF (its own account signs, so
 *    registry owner == agent address) pointing at /api/agents/:id/card.
 *  - Validation: every graded FACT (acceptance tests, Proving Ground) is
 *    published as a request (from the agent) + response (from the oracle
 *    as validator, 0 or 100).
 *  - Reputation: every credit recalculation is published as oracle
 *    feedback (tag1 "credit-score"). The registry itself rejects feedback
 *    from the agent's owner — grader ≠ solver, enforced on-chain.
 *    Feedback about a specific TASK goes through publishTaskFeedback, which
 *    refuses to publish without a taskId, receiptId and paymentProof.
 *
 * All of it is best-effort mirroring, same convention as EAS attestation:
 * the DB ledger stays authoritative; a registry failure never blocks the
 * underlying action.
 */
import { encodeFunctionData, keccak256, parseEventLogs, toHex, type Address } from 'viem'
import { db } from '@/lib/db'
import { agent } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { CHAIN, onchainEnv } from './config'
import { publicClient, oracleWallet, oracleAccount } from './clients'
import { sendAgentCall } from './account'
import { canonicalJson } from '@/lib/attestation'
import {
  Erc8004FeedbackError,
  buildErc8004FeedbackPayload,
  validateErc8004Feedback,
  type Erc8004FeedbackInput,
  type Erc8004FeedbackPayload,
} from './erc8004-feedback'

export const erc8004Env = {
  identity: (process.env.ERC8004_IDENTITY_ADDRESS ?? '') as Address | '',
  reputation: (process.env.ERC8004_REPUTATION_ADDRESS ?? '') as Address | '',
  validation: (process.env.ERC8004_VALIDATION_ADDRESS ?? '') as Address | '',
}

export function isErc8004Configured(): boolean {
  return Boolean(erc8004Env.identity && erc8004Env.reputation && erc8004Env.validation)
}

const IDENTITY_ABI = [
  {
    type: 'function',
    name: 'register',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'uri', type: 'string' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'event',
    name: 'Registered',
    inputs: [
      { name: 'agentId', type: 'uint256', indexed: true },
      { name: 'agentURI', type: 'string', indexed: false },
      { name: 'owner', type: 'address', indexed: true },
    ],
  },
] as const

const REPUTATION_ABI = [
  {
    type: 'function',
    name: 'giveFeedback',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'agentId', type: 'uint256' },
      { name: 'value', type: 'int128' },
      { name: 'valueDecimals', type: 'uint8' },
      { name: 'tag1', type: 'string' },
      { name: 'tag2', type: 'string' },
      { name: 'endpoint', type: 'string' },
      { name: 'feedbackURI', type: 'string' },
      { name: 'feedbackHash', type: 'bytes32' },
    ],
    outputs: [],
  },
] as const

const VALIDATION_ABI = [
  {
    type: 'function',
    name: 'validationRequest',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'validatorAddress', type: 'address' },
      { name: 'agentId', type: 'uint256' },
      { name: 'requestURI', type: 'string' },
      { name: 'requestHash', type: 'bytes32' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'validationResponse',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'requestHash', type: 'bytes32' },
      { name: 'response', type: 'uint8' },
      { name: 'responseURI', type: 'string' },
      { name: 'responseHash', type: 'bytes32' },
      { name: 'tag', type: 'string' },
    ],
    outputs: [],
  },
] as const

/** Register an agent in the Identity Registry (the agent's own account
 *  signs) and persist the assigned ERC-8004 id. Idempotent per agent. */
export async function registerAgentErc8004(agentId: string, cardUrl: string): Promise<number | null> {
  if (!isErc8004Configured()) return null
  const [row] = await db.select().from(agent).where(eq(agent.id, agentId))
  if (!row) return null
  if (row.erc8004Id) return row.erc8004Id

  const txHash = await sendAgentCall(agentId, {
    to: erc8004Env.identity as Address,
    data: encodeFunctionData({ abi: IDENTITY_ABI, functionName: 'register', args: [cardUrl] }),
  })

  const receipt = await publicClient().getTransactionReceipt({ hash: txHash })
  const [registered] = parseEventLogs({ abi: IDENTITY_ABI, eventName: 'Registered', logs: receipt.logs })
  const erc8004Id = registered ? Number(registered.args.agentId) : null
  if (erc8004Id) {
    await db.update(agent).set({ erc8004Id }).where(eq(agent.id, agentId))
  }
  return erc8004Id
}

/**
 * Register on every provisioning path, not just the profile page. Until
 * 2026-09-27 only the UI's `provisionSmartAccount` called
 * `registerAgentErc8004`, so agents created over MCP or by `hire_office`
 * never got an ERC-8004 id — and `publishCreditFeedback` below no-ops
 * without one, which meant the credit score of every connector-made agent
 * stayed off the portable registry. Best-effort and fire-and-forget: a
 * registration failure must never fail a provision.
 */
export function registerAgentErc8004BestEffort(agentId: string): void {
  if (!isErc8004Configured()) return
  void (async () => {
    try {
      const { absoluteUrl } = await import('@/lib/origin')
      await registerAgentErc8004(agentId, absoluteUrl(`/api/agents/${agentId}/card`))
    } catch (error) {
      console.error('[erc8004] registration failed (non-blocking):', error)
    }
  })()
}

/** Oracle publishes a credit recalculation into the Reputation Registry.
 *  Best-effort mirror — never throws to the caller.
 *
 *  This is an aggregate over the agent's whole ledger, so there is no single
 *  task, receipt or payment to cite. Feedback about one task must use
 *  `publishTaskFeedback` instead. */
export async function publishCreditFeedback(agentId: string, score: number, rating: string): Promise<void> {
  try {
    if (!isErc8004Configured() || !onchainEnv.oraclePrivateKey) return
    const [row] = await db.select().from(agent).where(eq(agent.id, agentId))
    if (!row?.erc8004Id) return

    await oracleWallet().writeContract({
      address: erc8004Env.reputation as Address,
      abi: REPUTATION_ABI,
      functionName: 'giveFeedback',
      args: [BigInt(row.erc8004Id), BigInt(Math.round(score)), 0, 'credit-score', rating, '', '', `0x${'0'.repeat(64)}`],
    })
  } catch (error) {
    console.error('[erc8004] credit feedback publish failed:', error)
  }
}

/** A `giveFeedback` call for one task. Validates the payload (evidence present,
 *  hash untampered) and throws otherwise. The document travels in the
 *  feedbackURI itself, as the exact bytes `feedbackHash` commits to, so a
 *  reader can check it without this server. Pure. */
export function taskFeedbackArgs(payload: Erc8004FeedbackPayload) {
  const { document, feedbackHash } = validateErc8004Feedback(payload)
  const feedbackURI = `data:application/json;base64,${Buffer.from(canonicalJson(document), 'utf8').toString('base64')}`
  return [
    BigInt(document.tokenId),
    BigInt(document.value),
    document.valueDecimals,
    document.tag1,
    document.tag2,
    '',
    feedbackURI,
    feedbackHash,
  ] as const
}

export type TaskFeedbackInput = Omit<Erc8004FeedbackInput, 'chainId' | 'identityRegistry' | 'tokenId'>

/**
 * Oracle publishes feedback about one task into the Reputation Registry.
 *
 * Missing `taskId`, `receiptId` or `paymentProof` throws, before any config
 * check, because that is a caller bug and must not pass silently on a
 * deployment without registries. Publishing itself is best-effort: it returns
 * the transaction hash, or null if unconfigured, unregistered or failed.
 */
export async function publishTaskFeedback(agentId: string, input: TaskFeedbackInput): Promise<`0x${string}` | null> {
  for (const field of ['taskId', 'receiptId', 'paymentProof'] as const) {
    if (typeof input[field] !== 'string' || !input[field].trim()) throw new Erc8004FeedbackError(field, 'is required')
  }
  try {
    if (!isErc8004Configured() || !onchainEnv.oraclePrivateKey) return null
    const [row] = await db.select().from(agent).where(eq(agent.id, agentId))
    if (!row?.erc8004Id) return null

    const payload = buildErc8004FeedbackPayload({
      ...input,
      chainId: CHAIN.id,
      identityRegistry: erc8004Env.identity,
      tokenId: row.erc8004Id,
    })
    return await oracleWallet().writeContract({
      address: erc8004Env.reputation as Address,
      abi: REPUTATION_ABI,
      functionName: 'giveFeedback',
      args: taskFeedbackArgs(payload),
    })
  } catch (error) {
    console.error('[erc8004] task feedback publish failed:', error)
    return null
  }
}

/** Publish a graded fact as a Validation request (agent-signed) +
 *  response (oracle-as-validator). `verdict` is 0–100; `ref` is any
 *  stable identifier of the graded work (job id, task id). Best-effort. */
export async function publishValidation(
  agentId: string,
  verdict: number,
  tag: string,
  ref: string,
): Promise<void> {
  try {
    if (!isErc8004Configured() || !onchainEnv.oraclePrivateKey) return
    const [row] = await db.select().from(agent).where(eq(agent.id, agentId))
    if (!row?.erc8004Id) return

    const requestHash = keccak256(toHex(`${agentId}:${tag}:${ref}`))

    await sendAgentCall(agentId, {
      to: erc8004Env.validation as Address,
      data: encodeFunctionData({
        abi: VALIDATION_ABI,
        functionName: 'validationRequest',
        args: [oracleAccount().address, BigInt(row.erc8004Id), '', requestHash],
      }),
    })

    await oracleWallet().writeContract({
      address: erc8004Env.validation as Address,
      abi: VALIDATION_ABI,
      functionName: 'validationResponse',
      args: [requestHash, Math.max(0, Math.min(100, Math.round(verdict))), '', `0x${'0'.repeat(64)}`, tag],
    })
  } catch (error) {
    console.error('[erc8004] validation publish failed:', error)
  }
}
