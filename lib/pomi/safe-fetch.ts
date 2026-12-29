/**
 * Fetching a URL that a stranger chose: their Agent Card, JWKS or registration
 * document. Public HTTPS names only, no redirects, bounded time and size.
 *
 * Name-based, like `refuseUrl`: it cannot see a public name that resolves to a
 * private address. On Workers, `global_fetch_strictly_public` covers that.
 */
import { refuseUrl } from '@/lib/office-source-fetch'

const TIMEOUT_MS = 5_000
export const MAX_DOCUMENT_BYTES = 64 * 1024

/** Null when the stream holds more than `max` bytes. */
export async function readBounded(source: Request | Response, max: number): Promise<string | null> {
  if (Number(source.headers.get('content-length') ?? 0) > max) return null
  if (!source.body) return ''
  const reader = source.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks).toString('utf8')
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
}

/** Parsed JSON, or a throw. */
export async function fetchPublicJson(raw: string): Promise<unknown> {
  const refusal = refuseUrl(raw)
  if (refusal) throw new Error(refusal)
  const { hostname } = new URL(raw)
  // URL has already normalised every IPv4 spelling to dotted decimal.
  if (hostname.startsWith('[') || /^[\d.]+$/.test(hostname) || !hostname.includes('.')) {
    throw new Error('Only public host names are fetched')
  }
  const response = await fetch(raw, {
    redirect: 'manual',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (response.status !== 200) throw new Error(`Expected 200, got ${response.status}`)
  const body = await readBounded(response, MAX_DOCUMENT_BYTES)
  if (body === null) throw new Error('Document is too large')
  return JSON.parse(body)
}
