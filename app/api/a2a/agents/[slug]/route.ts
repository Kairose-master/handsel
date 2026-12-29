import { clientIp, rateLimited } from '@/lib/rate-limit'

/**
 * POST /api/a2a/agents/:slug: A2A v1.0 and v0.3 for one opted-in agent.
 * Messages are held until its owner approves them (docs/pomi-a2a.md).
 */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const headers = { 'Cache-Control': 'no-store', 'Retry-After': '60' }
  if (rateLimited(clientIp(request), { bucket: 'a2a', windowMs: 60_000, max: 60 })) {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many requests' } }, { status: 429, headers })
  }
  const [{ handleSignedA2A, MAX_BODY_BYTES }, { readBounded }, { inboxUrl }] = await Promise.all([
    import('@/lib/pomi/inbound'),
    import('@/lib/pomi/safe-fetch'),
    import('@/lib/pomi/cards'),
  ])
  const { slug } = await params
  const text = await readBounded(request, MAX_BODY_BYTES)
  if (text === null) {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Payload exceeds 32 KB' } },
      { status: 413, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  return handleSignedA2A({
    text,
    authorization: request.headers.get('authorization'),
    a2aVersion: request.headers.get('a2a-version'),
    targetUrl: inboxUrl(slug),
    slug,
  })
}
