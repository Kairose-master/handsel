/**
 * Configuration for the Pomi A2A / Poppy 1.0 surface. Everything is off until
 * set, and every unset or malformed value closes the surface instead of
 * weakening it. Variable names are listed in docs/pomi-a2a.md.
 */
import type { KeyObject } from 'node:crypto'
import { absoluteUrl, origin } from '@/lib/origin'
import { exportPublicJwk, importPrivateEcJwk, jwkThumbprint, type PrivateEcJwk, type PublishedEcJwk } from './vendor/jws'

export const POPPY_ENDPOINT_PATH = '/api/a2a/poppy/conversations'
export const JWKS_PATH = '/.well-known/jwks.json'

const text = (name: string) => process.env[name]?.trim() || null

/** Inbox that receives Poppy conversations and untargeted A2A messages. */
export const defaultInboxSlug = () => text('POMI_INBOX_SLUG')

/** Accepted Poppy operator `client_id`s. Empty by default: this deployment
 *  contacts no operator, Pomi's included, until its owner lists one. */
export function allowedOperators(): string[] {
  return (text('POPPY_ALLOWED_OPERATORS') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

/** Merchant identity, or null when the origin is not public HTTPS. */
export function publicHttpsOrigin(): { origin: string; host: string } | null {
  const url = new URL(origin())
  return url.protocol === 'https:' ? { origin: url.origin, host: url.host.toLowerCase() } : null
}

export type CardSigner = { privateKey: KeyObject; kid: string; jku: string; publishedJwk: PublishedEcJwk }

/**
 * A P-256 private key held in `name` as a JSON JWK. Null when unset; throws
 * when set but unusable, so a typo cannot pass for "not configured".
 */
export function privateJwkFromEnv(name: string): KeyObject | null {
  const raw = text(name)
  if (!raw) return null
  try {
    return importPrivateEcJwk(JSON.parse(raw) as PrivateEcJwk)
  } catch {
    // The cause can quote the key, so it is not attached.
    throw new Error(`${name} is not a valid P-256 private JWK`)
  }
}

/** Signs Agent Cards with `POMI_ES256_PRIVATE_JWK`. */
export function cardSigner(): CardSigner | null {
  const privateKey = privateJwkFromEnv('POMI_ES256_PRIVATE_JWK')
  if (!privateKey) return null
  const jwk = exportPublicJwk(privateKey) // never carries `d`
  const kid = jwkThumbprint(jwk)
  return { privateKey, kid, jku: absoluteUrl(JWKS_PATH), publishedJwk: { ...jwk, kid, alg: 'ES256', use: 'sig' } }
}
