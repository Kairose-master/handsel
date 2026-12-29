/**
 * Optional read-only client for an external Engram memory server.
 *
 * Disabled, with no network call, while `ENGRAM_MCP_URL` is unset. When set,
 * each retrieval is one self-contained MCP `resources/read` POST of
 * `engram://retrieve`, with no session and no cache.
 *
 * Everything that comes back is `untrusted_data`, whatever label the server
 * claims: memory is written by other parties, so it may inform a prompt but
 * never authorize an action.
 */
import { findRpcResponse, parseRpcBody } from '@/lib/mcp-client'
import type { IfcLabel } from '@/lib/db/schema-trust'

const MAX_ITEMS = 20
const MAX_ITEM_CHARS = 8_000
const TIMEOUT_MS = 10_000

export type EngramItem = {
  uri: string
  text: string
  ifcLabel: Extract<IfcLabel, 'untrusted_data'>
}

/** `error` is set when Engram is enabled but the read failed. Memory is
 *  optional context, so a failure is reported rather than thrown. */
export type EngramResult = { enabled: boolean; items: EngramItem[]; error?: string }

function endpoint(raw: string): string {
  const url = new URL(raw)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('ENGRAM_MCP_URL must be https (http is allowed for localhost)')
  }
  return url.href
}

export async function retrieveEngram(query: string, limit = 5): Promise<EngramResult> {
  const configured = process.env.ENGRAM_MCP_URL?.trim()
  if (!configured) return { enabled: false, items: [] }

  try {
    const count = Math.min(MAX_ITEMS, Math.max(1, Math.trunc(limit) || 1))
    const uri = `engram://retrieve?${new URLSearchParams({ query, limit: String(count) })}`
    const res = await fetch(endpoint(configured), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`Engram answered ${res.status}`)

    const reply = findRpcResponse(parseRpcBody(await res.text(), res.headers.get('content-type')), 1)
    if (!reply) throw new Error('Engram sent no JSON-RPC response')
    if (reply.error) throw new Error(reply.error.message ?? 'Engram returned an error')

    const contents = (reply.result as { contents?: unknown } | undefined)?.contents
    if (!Array.isArray(contents)) throw new Error('Engram sent no contents')
    const items = contents
      .filter((c): c is { uri?: unknown; text: string } => typeof c?.text === 'string')
      .slice(0, count)
      .map((c) => ({
        uri: typeof c.uri === 'string' ? c.uri : uri,
        text: c.text.slice(0, MAX_ITEM_CHARS),
        ifcLabel: 'untrusted_data' as const,
      }))
    return { enabled: true, items }
  } catch (error) {
    return { enabled: true, items: [], error: error instanceof Error ? error.message : String(error) }
  }
}
