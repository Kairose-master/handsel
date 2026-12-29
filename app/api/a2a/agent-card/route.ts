import { buildPlatformAgentCard } from '@/lib/a2a/agent-card'

// Built from env and the registry at request time, never frozen at build time.
export const dynamic = 'force-dynamic'

/** GET /api/a2a/agent-card — this deployment's A2A Agent Card. Public.
 *  Signed (A2A 8.4) when POMI_ES256_PRIVATE_JWK is set. */
export async function GET() {
  const { publishPlatformCard } = await import('@/lib/pomi/cards')
  return new Response(JSON.stringify(await publishPlatformCard(await buildPlatformAgentCard())), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
  })
}
