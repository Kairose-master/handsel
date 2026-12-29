/**
 * Signed receipts — a server's portable statement "I answered THIS request
 * with THIS result", verifiable without asking the server again.
 *
 * Two separate questions, both answered explicitly:
 *   • signature   — who signed it?
 *   • correlation — which request does it answer (requestId + reqHash + nonce)?
 * A genuine receipt for someone else's request passes the first and must fail
 * the second, so `valid` alone is not enough when no expectation was supplied:
 * read `correlated` too.
 *
 * Receipts are durable evidence and do not expire. Set `maxAgeMs` where
 * freshness matters.
 */
import { createPublicKey, randomUUID } from 'node:crypto'
import {
  hashCanonical,
  isKeyIn,
  isNonEmptyString,
  isRecord,
  isSha256Hex,
  isTimestamp,
  MAX_CLOCK_SKEW_MS,
  publicKeyPemOf,
  signCanonical,
  verifyCanonical,
} from './envelope'

const RECEIPT_DOMAIN = 'handsel.signed-receipt.v1'
const STATUSES = ['completed', 'failed', 'indeterminate'] as const

export type ReceiptStatus = (typeof STATUSES)[number]

export interface SignedReceipt {
  receiptId: string
  requestId: string
  target: string
  action: string
  reqHash: string
  nonce: string
  /** SHA-256 of the canonical result. */
  resultHash: string
  status: ReceiptStatus
  /** Epoch ms. */
  issuedAt: number
  serverSignature: string
  serverPublicKey: string
}

/** The request half can be copied straight from a verified RequestEnvelope. */
export type IssueReceiptParams = Pick<SignedReceipt, 'requestId' | 'target' | 'action' | 'reqHash' | 'nonce' | 'status'> & {
  receiptId?: string
  issuedAt?: number
} & ({ result: unknown; resultHash?: undefined } | { resultHash: string; result?: undefined })

export interface ExpectedRequest {
  requestId?: string
  reqHash?: string
  nonce?: string
}

export interface VerifyReceiptOptions {
  now?: number
  /** Keys accepted for this server. An empty list trusts nobody. */
  trustedServerKeys?: readonly string[]
  maxAgeMs?: number
}

export type ReceiptFailure = 'malformed' | 'bad_signature' | 'untrusted_signer' | 'not_yet_valid' | 'expired' | 'correlation_mismatch'

export type ReceiptVerification =
  | {
      valid: true
      /** True only when requestId, reqHash AND nonce were all supplied and matched. */
      correlated: boolean
      signerPinned: boolean
      /** The signed outcome is a definite success. `valid` is about the
       *  document: an authentic "failed" receipt is valid and not accepted. */
      accepted: boolean
    }
  | { valid: false; code: ReceiptFailure; reason: string }

// ── this deployment's key ──────────────────────────────────────────────────

/** The PUBLIC half of the receipt key, as /.well-known/receipt-keys.json serves it. */
export interface ReceiptPublicKey {
  /** RFC 7638 thumbprint, so the same key always has the same id. */
  kid: string
  alg: 'EdDSA'
  kty: 'OKP'
  crv: 'Ed25519'
  /** Raw public key, base64url. */
  x: string
  pem: string
  use: 'sig'
}

/** PRIVATE key PEM, or undefined when none is configured. Accepts `\n` escapes for newlines. */
export function receiptSigningKey(raw = process.env.HANDSEL_RECEIPT_SIGNING_KEY): string | undefined {
  return raw?.trim() ? raw.trim().replace(/\\n/g, '\n') : undefined
}

/** Null when no key is configured. Throws for an unusable one, without quoting it. */
export function receiptPublicKey(raw?: string): ReceiptPublicKey | null {
  const privateKey = receiptSigningKey(raw)
  if (!privateKey) return null
  try {
    const pem = publicKeyPemOf(privateKey)
    const { x } = createPublicKey(pem).export({ format: 'jwk' })
    if (x) {
      const jwk = { crv: 'Ed25519', kty: 'OKP', x } as const
      const kid = Buffer.from(hashCanonical(jwk), 'hex').toString('base64url')
      return { kid, alg: 'EdDSA', ...jwk, pem, use: 'sig' }
    }
  } catch {
    // The cause is dropped: nothing derived from the key belongs in a log.
  }
  throw new Error('HANDSEL_RECEIPT_SIGNING_KEY is not an Ed25519 private key in PEM')
}

/** Map a grader's `passed` to a status. Anything but a real boolean is indeterminate. */
export function receiptStatusOf(passed: boolean | null | undefined): ReceiptStatus {
  return passed === true ? 'completed' : passed === false ? 'failed' : 'indeterminate'
}

export function issueSignedReceipt(params: IssueReceiptParams, serverPrivateKeyPem: string): SignedReceipt {
  if (params.result !== undefined && params.resultHash !== undefined) {
    throw new TypeError('issueSignedReceipt: pass result or resultHash, not both')
  }
  const unsigned: Omit<SignedReceipt, 'serverSignature'> = {
    receiptId: params.receiptId ?? randomUUID(),
    requestId: params.requestId,
    target: params.target,
    action: params.action,
    reqHash: params.reqHash,
    nonce: params.nonce,
    resultHash: params.resultHash ?? hashCanonical(params.result),
    status: params.status,
    issuedAt: params.issuedAt ?? Date.now(),
    serverPublicKey: publicKeyPemOf(serverPrivateKeyPem),
  }
  if (!isWellFormed(unsigned)) throw new TypeError('issueSignedReceipt: missing or invalid receipt field')
  return { ...unsigned, serverSignature: signCanonical(RECEIPT_DOMAIN, unsigned, serverPrivateKeyPem) }
}

function isWellFormed(r: Record<string, unknown> | Omit<SignedReceipt, 'serverSignature'>): boolean {
  return (
    [r.receiptId, r.requestId, r.target, r.action, r.nonce, r.serverPublicKey].every(isNonEmptyString) &&
    isSha256Hex(r.reqHash) &&
    isSha256Hex(r.resultHash) &&
    isTimestamp(r.issuedAt) &&
    (STATUSES as readonly unknown[]).includes(r.status)
  )
}

const fail = (code: ReceiptFailure, reason: string): ReceiptVerification => ({ valid: false, code, reason })

/** Pure and local. Never throws for bad input. */
export function verifyReceipt(
  receipt: SignedReceipt,
  expectedRequest?: ExpectedRequest,
  options: VerifyReceiptOptions = {},
): ReceiptVerification {
  if (!isRecord(receipt) || !isWellFormed(receipt)) return fail('malformed', 'receipt is missing or has invalid fields')

  // Who signed?
  const { serverSignature, ...unsigned } = receipt
  if (!verifyCanonical(RECEIPT_DOMAIN, unsigned, serverSignature, receipt.serverPublicKey)) {
    return fail('bad_signature', 'server signature is missing, malformed or does not verify')
  }
  const { trustedServerKeys, maxAgeMs } = options
  if (trustedServerKeys && !isKeyIn(receipt.serverPublicKey, trustedServerKeys)) {
    return fail('untrusted_signer', 'signing key is not a trusted server key')
  }

  const now = options.now ?? Date.now()
  if (!isTimestamp(now)) return fail('malformed', 'verifier clock is invalid')
  if (receipt.issuedAt - now > MAX_CLOCK_SKEW_MS) return fail('not_yet_valid', 'issuedAt is more than 300s in the future')
  if (maxAgeMs !== undefined && !(now - receipt.issuedAt <= maxAgeMs)) return fail('expired', 'receipt is older than maxAgeMs')

  // Which request does it answer?
  let matched = 0
  for (const field of ['requestId', 'reqHash', 'nonce'] as const) {
    if (!expectedRequest || !(field in expectedRequest)) continue
    // A present-but-undefined expectation is a caller that lost its value, not
    // one that chose to skip the check; it mismatches like any wrong value.
    if (expectedRequest[field] !== receipt[field]) {
      return fail('correlation_mismatch', `receipt answers a different request (${field})`)
    }
    matched++
  }
  return {
    valid: true,
    correlated: matched === 3,
    signerPinned: trustedServerKeys !== undefined,
    accepted: receipt.status === 'completed',
  }
}
