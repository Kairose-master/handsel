import { createHash, timingSafeEqual } from 'node:crypto'
import { StorageUnavailable } from './storage'

export const noStore = { 'Cache-Control': 'no-store' }

export const refuseOwner = (error: string, status: number) => Response.json({ error }, { status, headers: noStore })

/**
 * The user id that `POMI_OWNER_TOKEN` signs in as. It is its own account: it
 * owns the inboxes it creates and cannot see or act on a signed-up user's.
 */
export const OPERATOR_ID = 'pomi:operator'

const digest = (value: string) => createHash('sha256').update(value).digest()

/** False while `POMI_OWNER_TOKEN` is unset, whatever was sent. */
export function isOperatorToken(sent: string): boolean {
  const expected = process.env.POMI_OWNER_TOKEN?.trim()
  return Boolean(expected) && timingSafeEqual(digest(sent), digest(expected!))
}

/** Signed-in user id, or the refusal to return. */
export async function ownerId(request: Request): Promise<string | Response> {
  // A browser never attaches this header by itself, so it needs no origin
  // check. A wrong token is refused outright, never retried as a session.
  const bearer = /^bearer(?:\s+(.*))?$/i.exec(request.headers.get('authorization')?.trim() ?? '')
  if (bearer) return isOperatorToken(bearer[1] ?? '') ? OPERATOR_ID : refuseOwner('unauthorized', 401)

  const user = await (await import('./owner-session')).sessionUser(request)
  return 'id' in user ? user.id : refuseOwner(user.refused, user.refused === 'unauthorized' ? 401 : 403)
}

export async function ownerBody(request: Request): Promise<Record<string, unknown> | null> {
  const body: unknown = await request.json().catch(() => null)
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null
}

/** 503 instead of a crash on a deployment with no storage. */
export async function withStorage(respond: () => Promise<Response>): Promise<Response> {
  try {
    return await respond()
  } catch (error) {
    if (!(error instanceof StorageUnavailable)) throw error
    console.error('[pomi]', error.message)
    return refuseOwner('storage_unavailable', 503)
  }
}
