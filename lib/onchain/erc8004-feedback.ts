/**
 * ERC-8004 off-chain reputation feedback that must cite what it is about.
 *
 * A rating with no task, receipt, or payment behind it costs nothing to
 * fabricate, so all three are mandatory: building or validating a payload
 * without them throws. This checks that the evidence is NAMED and untampered,
 * not that it is true; resolving the receipt and payment is the reader's job.
 *
 * Pure: it builds the document and its `feedbackHash`. It does not publish.
 */
import { isAddress, keccak256, toBytes, type Address } from 'viem'
import { canonicalJson } from '@/lib/attestation'

export const ERC8004_FEEDBACK_SCHEMA = 'handsel.erc8004-feedback.v1'

export type Erc8004FeedbackInput = {
  chainId: number
  identityRegistry: string
  /** The rated agent's Identity Registry id. */
  tokenId: string | number | bigint
  /** Integer; the real rating is value / 10^valueDecimals. */
  value: number
  valueDecimals?: number
  tag1?: string
  tag2?: string
  taskId: string
  receiptId: string
  /** Settlement tx hash, or a payment receipt / AP2 mandate reference. */
  paymentProof: string
  createdAt?: string
}

export type Erc8004FeedbackDocument = {
  schema: typeof ERC8004_FEEDBACK_SCHEMA
  chainId: number
  identityRegistry: Address
  tokenId: string
  value: number
  valueDecimals: number
  tag1: string
  tag2: string
  taskId: string
  receiptId: string
  paymentProof: string
  createdAt: string
}

/** `feedbackHash` is keccak256 of the document's canonical JSON; publish those
 *  exact bytes at `feedbackURI` so the on-chain hash matches the file. */
export type Erc8004FeedbackPayload = { document: Erc8004FeedbackDocument; feedbackHash: `0x${string}` }

export class Erc8004FeedbackError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`ERC-8004 feedback rejected: ${field} ${reason}`)
    this.name = 'Erc8004FeedbackError'
  }
}

function parseDocument(raw: unknown): Erc8004FeedbackDocument {
  if (typeof raw !== 'object' || raw === null) throw new Erc8004FeedbackError('document', 'must be an object')
  const d = raw as Record<string, unknown>
  for (const field of ['taskId', 'receiptId', 'paymentProof'] as const) {
    const value = d[field]
    if (typeof value !== 'string' || !value.trim()) throw new Erc8004FeedbackError(field, 'is required')
  }
  const check = (ok: boolean, field: string, reason: string) => {
    if (!ok) throw new Erc8004FeedbackError(field, reason)
  }
  check(d.schema === ERC8004_FEEDBACK_SCHEMA, 'schema', `must be ${ERC8004_FEEDBACK_SCHEMA}`)
  check(Number.isSafeInteger(d.chainId) && (d.chainId as number) > 0, 'chainId', 'must be a positive integer')
  check(
    typeof d.identityRegistry === 'string' && isAddress(d.identityRegistry, { strict: false }),
    'identityRegistry',
    'must be an address',
  )
  check(typeof d.tokenId === 'string' && /^[1-9]\d{0,77}$/.test(d.tokenId), 'tokenId', 'must be a positive integer')
  check(Number.isSafeInteger(d.value), 'value', 'must be an integer')
  check(
    Number.isInteger(d.valueDecimals) && (d.valueDecimals as number) >= 0 && (d.valueDecimals as number) <= 18,
    'valueDecimals',
    'must be an integer from 0 to 18',
  )
  check(typeof d.tag1 === 'string', 'tag1', 'must be a string')
  check(typeof d.tag2 === 'string', 'tag2', 'must be a string')
  check(typeof d.createdAt === 'string' && !Number.isNaN(Date.parse(d.createdAt)), 'createdAt', 'must be a timestamp')
  return raw as Erc8004FeedbackDocument
}

const hashDocument = (document: Erc8004FeedbackDocument) => keccak256(toBytes(canonicalJson(document)))

export function buildErc8004FeedbackPayload(input: Erc8004FeedbackInput): Erc8004FeedbackPayload {
  const document = parseDocument({
    schema: ERC8004_FEEDBACK_SCHEMA,
    chainId: input.chainId,
    identityRegistry: input.identityRegistry,
    tokenId: String(input.tokenId),
    value: input.value,
    valueDecimals: input.valueDecimals ?? 0,
    tag1: input.tag1 ?? '',
    tag2: input.tag2 ?? '',
    taskId: input.taskId,
    receiptId: input.receiptId,
    paymentProof: input.paymentProof,
    createdAt: input.createdAt ?? new Date().toISOString(),
  })
  return { document, feedbackHash: hashDocument(document) }
}

/** Returns the payload if it may be published; throws otherwise. */
export function validateErc8004Feedback(payload: unknown): Erc8004FeedbackPayload {
  if (typeof payload !== 'object' || payload === null) throw new Erc8004FeedbackError('payload', 'must be an object')
  const { document: raw, feedbackHash } = payload as Record<string, unknown>
  const document = parseDocument(raw)
  if (feedbackHash !== hashDocument(document)) throw new Erc8004FeedbackError('feedbackHash', 'does not match the document')
  return { document, feedbackHash: feedbackHash as `0x${string}` }
}
