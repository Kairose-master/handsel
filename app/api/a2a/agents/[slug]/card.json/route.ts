import { describeError } from '@/lib/db/describe-error'

export const dynamic = 'force-dynamic'

/** GET /api/a2a/agents/:slug/card.json: signed card of an opted-in agent. */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { inboxCard } = await import('@/lib/pomi/cards')
  let card: Awaited<ReturnType<typeof inboxCard>>
  try {
    card = await inboxCard((await params).slug)
  } catch (error) {
    console.error('[pomi] inbox card unavailable:', describeError(error))
    return Response.json({ error: 'unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
  return card
    ? Response.json(card, { headers: { 'Cache-Control': 'public, max-age=60' } })
    : Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } })
}
