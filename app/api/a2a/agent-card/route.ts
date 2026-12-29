import { buildPlatformAgentCard } from '@/lib/a2a/agent-card'

// Built from env and the registry at request time, never frozen at build time.
export const dynamic = 'force-dynamic'

/** GET /api/a2a/agent-card — this deployment's A2A Agent Card. Public. */
export async function GET() {
  return new Response(JSON.stringify(await buildPlatformAgentCard()), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
  })
}
