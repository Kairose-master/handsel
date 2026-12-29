import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { agent } from '@/lib/db/schema'
import { clientIp, rateLimited } from '@/lib/rate-limit'
import { handleJsonRpc, postgresTaskStore, RPC, rpcError } from '@/lib/a2a/tasks'

const MAX_BODY_BYTES = 256 * 1024
const HEADERS = { 'Cache-Control': 'no-store' }

async function agentExists(id: string): Promise<boolean> {
  const [row] = await db.select({ id: agent.id }).from(agent).where(eq(agent.id, id))
  return Boolean(row)
}

/**
 * POST /api/a2a — A2A JSON-RPC 2.0 (`tasks/send`, `tasks/get`, `tasks/cancel`).
 *
 * Unauthenticated because sending only mints a signed token: it runs nothing
 * and moves no money. Protocol errors are HTTP 200 with a JSON-RPC error.
 * `?agentId=` addresses one agent; that is the `url` its card publishes.
 *
 * The same URL also serves signed A2A v1.0 and v0.3 (`SendMessage`,
 * `message/send`, ...), which authenticates every call and holds every message
 * for its owner: lib/pomi/inbound.ts, docs/pomi-a2a.md.
 */
export async function POST(request: Request) {
  // Abuse damping only; no trust decision depends on this in-memory counter.
  if (rateLimited(clientIp(request), { bucket: 'a2a', windowMs: 60_000, max: 60 })) {
    return Response.json(rpcError(null, -32000, 'Too many requests'), { status: 429, headers: HEADERS })
  }
  const tooLarge = () =>
    Response.json(rpcError(null, RPC.INVALID_REQUEST, 'Invalid Request: body too large'), { status: 413, headers: HEADERS })
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return tooLarge()
  const text = await request.text()
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return tooLarge()

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return Response.json(rpcError(null, RPC.PARSE_ERROR, 'Parse error'), { headers: HEADERS })
  }
  const authorization = request.headers.get('authorization')
  const { handleSignedA2A, isSignedA2ARequest } = await import('@/lib/pomi/inbound')
  if (isSignedA2ARequest(body, authorization)) {
    const [{ absoluteUrl }, { defaultInboxSlug }] = await Promise.all([import('@/lib/origin'), import('@/lib/pomi/config')])
    return handleSignedA2A({
      text,
      authorization,
      a2aVersion: request.headers.get('a2a-version'),
      targetUrl: absoluteUrl('/api/a2a'),
      defaultSlug: defaultInboxSlug(),
    })
  }

  const response = await handleJsonRpc(body, {
    store: postgresTaskStore,
    agentId: new URL(request.url).searchParams.get('agentId'),
    agentExists,
  })
  return response === null ? new Response(null, { status: 204, headers: HEADERS }) : Response.json(response, { headers: HEADERS })
}
