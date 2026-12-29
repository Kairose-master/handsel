import { clientIp, rateLimited } from '@/lib/rate-limit'
import type { PoppyRoute } from './poppy'

/** Shared entry of the three Poppy routes. An operator calls for many users
 *  from few addresses, so the limit is per address and generous. */
export async function servePoppy(request: Request, route: PoppyRoute): Promise<Response> {
  if (rateLimited(clientIp(request), { bucket: 'poppy', windowMs: 60_000, max: 600 })) {
    return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } })
  }
  const { handlePoppy } = await import('./poppy')
  return handlePoppy(request, route)
}
