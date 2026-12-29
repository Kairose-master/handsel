import { noStore, ownerId, withStorage } from '@/lib/pomi/owner-request'

export const dynamic = 'force-dynamic'

/** GET /api/a2a/holds: the owner's inboxes and held threads. */
export async function GET(request: Request) {
  const user = await ownerId(request)
  if (typeof user !== 'string') return user
  const { ownerOverview } = await import('@/lib/pomi/owner')
  return withStorage(async () => Response.json(await ownerOverview(user), { headers: noStore }))
}
