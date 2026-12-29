import { noStore, ownerBody, ownerId, refuseOwner, withStorage } from '@/lib/pomi/owner-request'

/**
 * POST /api/a2a/inbox { agentId, reachable }: opt one of your agents in or out
 * of external messages. Off until this is called. Without the agent database
 * only the operator token may, and may also give { slug, name, description }.
 */
export async function POST(request: Request) {
  const user = await ownerId(request)
  if (typeof user !== 'string') return user
  const body = await ownerBody(request)
  const { agentId, reachable, slug, name, description } = body ?? {}
  if (typeof agentId !== 'string' || typeof reachable !== 'boolean') return refuseOwner('invalid_request', 400)
  const [{ setInboxReachable }, { inboxUrl }] = await Promise.all([import('@/lib/pomi/owner'), import('@/lib/pomi/cards')])
  return withStorage(async () => {
    const inbox = await setInboxReachable(user, agentId, reachable, { slug, name, description })
    if (typeof inbox === 'string') return refuseOwner(inbox, { not_found: 404, invalid_request: 400, slug_conflict: 409 }[inbox])
    return Response.json({ ...inbox, url: inboxUrl(inbox.slug), cardUrl: `${inboxUrl(inbox.slug)}/card.json` }, { headers: noStore })
  })
}
