/**
 * Signed request envelopes — who is asking whom to do what, with which exact
 * body, checkable by anyone holding the envelope and the body.
 *
 * Stateless by design: nothing here remembers a request. The one fact a
 * signature cannot carry — "has this nonce been seen?" — is asked of a store
 * the caller supplies.
 *
 * What a valid signature does NOT say. `publicKey` travels inside the
 * envelope, so on its own a signature proves the holder of THAT key signed,
 * not that the key belongs to `callerId`: anyone can mint a key and claim any
 * name. Pass `trustedPublicKeys` to authenticate the caller; the result's
 * `signerPinned` and `replayChecked` say which checks actually ran.
 *
 * This file also owns the primitives receipts and mandates share. Only
 * `node:crypto`, no app imports. All timestamps are epoch MILLISECONDS; a
 * timestamp in seconds lands in 1970 and is refused.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto'

export const MAX_CLOCK_SKEW_MS = 300_000

const SHA256_HEX = /^[0-9a-f]{64}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/

// ── shared primitives ──────────────────────────────────────────────────────

/** Deterministic JSON: keys sorted recursively, no whitespace, undefined
 *  properties dropped. Byte-identical to `lib/attestation.ts` for plain JSON,
 *  but THROWS on anything JSON cannot represent (NaN, bigint, Date, Map, …)
 *  instead of flattening it: two different values must never share a hash. */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set())
}

function serialize(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number')
    return JSON.stringify(value)
  }
  if (typeof value !== 'object') throw new TypeError(`canonicalJson: ${typeof value} is not JSON`)
  if (ancestors.has(value)) throw new TypeError('canonicalJson: circular reference')

  ancestors.add(value)
  let out: string
  if (Array.isArray(value)) {
    // Array.from visits holes as undefined, which then throws; map() skips them.
    out = `[${Array.from(value, (v) => serialize(v, ancestors)).join(',')}]`
  } else {
    const proto = Object.getPrototypeOf(value)
    if (proto !== null && Object.getPrototypeOf(proto) !== null) {
      throw new TypeError('canonicalJson: only plain objects and arrays are JSON')
    }
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    out = `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serialize(v, ancestors)}`).join(',')}}`
  }
  ancestors.delete(value)
  return out
}

/** Lowercase SHA-256 hex (no 0x) over the canonical bytes of `value`. */
export function hashCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

export interface Ed25519KeyPairPem {
  publicKeyPem: string
  privateKeyPem: string
}

export function generateEd25519KeyPair(): Ed25519KeyPairPem {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

/** The SPKI PEM for a private key — what a signer embeds next to its signature. */
export function publicKeyPemOf(privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem)
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('signing key must be Ed25519')
  return createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString()
}

/** createPublicKey also accepts a PRIVATE pem and derives from it, so the
 *  header is checked: a leaked private key must not pass as an identity. */
function parsePublicKey(pem: unknown): KeyObject | null {
  if (typeof pem !== 'string' || !pem.trimStart().startsWith('-----BEGIN PUBLIC KEY-----')) return null
  try {
    const key = createPublicKey(pem)
    return key.asymmetricKeyType === 'ed25519' ? key : null
  } catch {
    return null
  }
}

/** Is `candidate` one of `keys`? Compares key material, not PEM whitespace. */
export function isKeyIn(candidate: string, keys: readonly string[]): boolean {
  const der = (pem: string) => parsePublicKey(pem)?.export({ type: 'spki', format: 'der' }).toString('base64')
  const wanted = der(candidate)
  return wanted !== undefined && keys.some((k) => der(k) === wanted)
}

/** `domain` is inside the signed bytes, so a signature over one kind of
 *  object can never be replayed as another kind with the same fields. */
function signingBytes(domain: string, body: object): Buffer {
  return Buffer.from(`${domain}\n${canonicalJson(body)}`, 'utf8')
}

/** Ed25519 over domain + canonical body, base64url. */
export function signCanonical(domain: string, body: object, privateKeyPem: string): string {
  return sign(null, signingBytes(domain, body), createPrivateKey(privateKeyPem)).toString('base64url')
}

/** False — never a throw — for any malformed key, signature or body. */
export function verifyCanonical(domain: string, body: object, signature: unknown, publicKeyPem: unknown): boolean {
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return false
  const key = parsePublicKey(publicKeyPem)
  if (!key) return false
  try {
    return verify(null, signingBytes(domain, body), key, Buffer.from(signature, 'base64url'))
  } catch {
    return false
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0
export const isTimestamp = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
export const isSha256Hex = (v: unknown): v is string => typeof v === 'string' && SHA256_HEX.test(v)

// ── request envelope ───────────────────────────────────────────────────────

const ENVELOPE_DOMAIN = 'handsel.request-envelope.v1'

export interface RequestEnvelope {
  requestId: string
  callerId: string
  target: string
  action: string
  /** SHA-256 of the canonical request body. */
  reqHash: string
  nonce: string
  issuedAt: number
  expiresAt: number
  mandateId?: string
  /** base64url Ed25519 over every other field, `publicKey` included. */
  signature: string
  /** SPKI PEM. */
  publicKey: string
}

export interface EnvelopeMeta {
  callerId: string
  target: string
  action: string
  mandateId?: string
  requestId?: string
  nonce?: string
  issuedAt?: number
  /** Defaults to issuedAt + 300s. A later value does not extend acceptance:
   *  the verifier's window around `issuedAt` still applies. */
  expiresAt?: number
}

export type EnvelopeFailure =
  | 'malformed'
  | 'bad_signature'
  | 'untrusted_signer'
  | 'wrong_target'
  | 'wrong_action'
  | 'hash_mismatch'
  | 'not_yet_valid'
  | 'expired'
  | 'replayed'
  | 'replay_check_failed'

export type EnvelopeVerification =
  | { valid: true; signerPinned: boolean; replayChecked: boolean }
  | { valid: false; code: EnvelopeFailure; reason: string }

export interface VerifyEnvelopeOptions {
  /** Epoch ms; defaults to the wall clock. */
  now?: number
  /** Keys accepted for this caller. An empty list trusts nobody. */
  trustedPublicKeys?: readonly string[]
  /** Refuse an envelope addressed to another service or operation. */
  expectedTarget?: string
  expectedAction?: string
  /**
   * True if the nonce was already used. Called LAST, only for envelopes that
   * passed everything else, so forgeries cannot burn nonces. Make it an atomic
   * check-and-record (`INSERT … ON CONFLICT DO NOTHING`): a separate read and
   * write lets two concurrent copies both through. Keep nonces for at least
   * 2 × MAX_CLOCK_SKEW_MS.
   */
  hasUsedNonce?: (nonce: string) => Promise<boolean> | boolean
}

/** Sign `payload` (the request body; use null for "no body"). */
export function signEnvelope(payload: unknown, privateKeyPem: string, meta: EnvelopeMeta): RequestEnvelope {
  const issuedAt = meta.issuedAt ?? Date.now()
  const unsigned: Omit<RequestEnvelope, 'signature'> = {
    requestId: meta.requestId ?? randomUUID(),
    callerId: meta.callerId,
    target: meta.target,
    action: meta.action,
    reqHash: hashCanonical(payload),
    nonce: meta.nonce ?? randomUUID(),
    issuedAt,
    expiresAt: meta.expiresAt ?? issuedAt + MAX_CLOCK_SKEW_MS,
    ...(meta.mandateId === undefined ? {} : { mandateId: meta.mandateId }),
    publicKey: publicKeyPemOf(privateKeyPem),
  }
  if (!isWellFormed(unsigned)) throw new TypeError('signEnvelope: missing or invalid envelope field')
  return { ...unsigned, signature: signCanonical(ENVELOPE_DOMAIN, unsigned, privateKeyPem) }
}

function isWellFormed(e: Record<string, unknown> | Omit<RequestEnvelope, 'signature'>): boolean {
  return (
    [e.requestId, e.callerId, e.target, e.action, e.nonce, e.publicKey].every(isNonEmptyString) &&
    isSha256Hex(e.reqHash) &&
    isTimestamp(e.issuedAt) &&
    isTimestamp(e.expiresAt) &&
    e.expiresAt > e.issuedAt &&
    (e.mandateId === undefined || isNonEmptyString(e.mandateId))
  )
}

const fail = (code: EnvelopeFailure, reason: string): EnvelopeVerification => ({ valid: false, code, reason })

/** Never throws for bad input: every failure is `{ valid: false }`. */
export async function verifyEnvelope(
  envelope: RequestEnvelope,
  body: unknown,
  options: VerifyEnvelopeOptions = {},
): Promise<EnvelopeVerification> {
  if (!isRecord(envelope) || !isWellFormed(envelope)) return fail('malformed', 'envelope is missing or has invalid fields')
  // Everything except the signature is signed, so an ADDED field breaks it too.
  const { signature, ...unsigned } = envelope
  if (!verifyCanonical(ENVELOPE_DOMAIN, unsigned, signature, envelope.publicKey)) {
    return fail('bad_signature', 'signature is missing, malformed or does not verify')
  }
  const { trustedPublicKeys, expectedTarget, expectedAction, hasUsedNonce } = options
  if (trustedPublicKeys && !isKeyIn(envelope.publicKey, trustedPublicKeys)) {
    return fail('untrusted_signer', 'signing key is not trusted for this caller')
  }
  if (expectedTarget !== undefined && envelope.target !== expectedTarget) {
    return fail('wrong_target', 'envelope is addressed to a different target')
  }
  if (expectedAction !== undefined && envelope.action !== expectedAction) {
    return fail('wrong_action', 'envelope authorizes a different action')
  }

  let bodyHash: string
  try {
    bodyHash = hashCanonical(body)
  } catch {
    return fail('malformed', 'request body is not canonicalizable JSON')
  }
  if (bodyHash !== envelope.reqHash) return fail('hash_mismatch', 'request body does not match the signed reqHash')

  const now = options.now ?? Date.now()
  if (!isTimestamp(now)) return fail('malformed', 'verifier clock is invalid')
  if (envelope.issuedAt - now > MAX_CLOCK_SKEW_MS) return fail('not_yet_valid', 'issuedAt is more than 300s in the future')
  if (now - envelope.issuedAt > MAX_CLOCK_SKEW_MS) return fail('expired', 'issuedAt is more than 300s in the past')
  if (now >= envelope.expiresAt) return fail('expired', 'envelope is past its expiresAt')

  if (hasUsedNonce) {
    let used: unknown
    try {
      used = await hasUsedNonce(envelope.nonce)
    } catch {
      return fail('replay_check_failed', 'nonce store could not be consulted')
    }
    if (used === true) return fail('replayed', 'nonce has already been used')
    if (used !== false) return fail('replay_check_failed', 'nonce store gave no definite answer')
  }
  return { valid: true, signerPinned: trustedPublicKeys !== undefined, replayChecked: hasUsedNonce !== undefined }
}
