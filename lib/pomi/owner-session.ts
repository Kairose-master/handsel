import { getSession } from '@/lib/get-session'
import { origin } from '@/lib/origin'

/**
 * The signed-in user behind the site's session cookie. Opens the database on
 * import, so owner-request.ts loads it only when no operator token was sent.
 */
export async function sessionUser(request: Request): Promise<{ id: string } | { refused: 'cross_site_request' | 'unauthorized' }> {
  // The browser attaches the cookie by itself, so a write must come from this site's own pages.
  const from = request.headers.get('origin')
  if (request.method !== 'GET' && (from !== origin() || !request.headers.get('content-type')?.startsWith('application/json'))) {
    return { refused: 'cross_site_request' }
  }
  const session = await getSession()
  return session ? { id: session.user.id } : { refused: 'unauthorized' }
}
