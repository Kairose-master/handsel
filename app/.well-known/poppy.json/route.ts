import { describeError } from '@/lib/db/describe-error'

export const dynamic = 'force-dynamic'

/** GET /.well-known/poppy.json: Poppy 1.0 discovery, 404 until configured. */
export async function GET() {
  const { poppyDiscovery } = await import('@/lib/pomi/poppy')
  const document = await poppyDiscovery().catch((error) => {
    console.error('[pomi] discovery failed:', describeError(error))
    return null
  })
  return document
    ? Response.json(document, { headers: { 'Cache-Control': 'public, max-age=300' } })
    : Response.json({ error: 'not_configured' }, { status: 404, headers: { 'Cache-Control': 'no-store' } })
}
