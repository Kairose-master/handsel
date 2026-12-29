/**
 * Sign-in for the approval screen. The operator token is posted once and
 * exchanged for a cookie; the cookie holds a random id, an expiry and a MAC,
 * never the token. Only the screen and its two form handlers accept it; the
 * JSON owner endpoints keep their own two sign-ins.
 *
 * The handlers are under /api/a2a, not /trust: the Cloudflare split sends a
 * route handler under /trust to the api Worker, which has no POMI_STORE.
 *
 * Nothing is stored, so signing out clears this browser's cookie only.
 * Changing POMI_OWNER_TOKEN changes the key and ends every session at once.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { origin } from '@/lib/origin'
import { readBounded } from './safe-fetch'

/** `__Host-` makes browsers insist on Secure, Path=/ and no Domain. */
export const SESSION_COOKIE = '__Host-pomi_operator'
export const APPROVALS_PATH = '/trust/approvals'
const SESSION_SECONDS = 8 * 60 * 60
/** A 4,000-character reply of emoji is about 48 KB once form-encoded. */
const MAX_FORM_BYTES = 64 * 1024

const ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict'
const clearedCookie = `${SESSION_COOKIE}=; Max-Age=0; ${ATTRIBUTES}`

function mac(purpose: 'session' | 'csrf', value: string): string | null {
  const token = process.env.POMI_OWNER_TOKEN?.trim()
  return token ? createHmac('sha256', token).update(`pomi-operator-${purpose}-v1\n${value}`).digest('base64url') : null
}

/** `expected` is ASCII, so a same-length input with wider characters differs in bytes and must not reach timingSafeEqual. */
function same(sent: string, expected: string | null): boolean {
  if (expected === null) return false
  const [a, b] = [Buffer.from(sent), Buffer.from(expected)]
  return a.length === b.length && timingSafeEqual(a, b)
}

/** `Set-Cookie` value. Only for a caller that has just proved it holds the token. */
export function newSessionCookie(now = Date.now()): string {
  const session = `${Math.floor(now / 1000) + SESSION_SECONDS}.${randomBytes(16).toString('base64url')}`
  return `${SESSION_COOKIE}=${session}.${mac('session', session)}; Max-Age=${SESSION_SECONDS}; ${ATTRIBUTES}`
}

/** The session behind a cookie value, with the token its forms must carry. Null when absent, forged or expired. */
export function readSession(cookie: string | undefined, now = Date.now()): { csrf: string } | null {
  const [, session, expires, signature] = /^((\d{1,12})\.[\w-]{22})\.([\w-]{43})$/.exec(cookie ?? '') ?? []
  if (!session || !same(signature, mac('session', session)) || Number(expires) * 1000 <= now) return null
  return { csrf: mac('csrf', session)! }
}

const cookieOf = (request: Request) =>
  request.headers.get('cookie')?.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1)

/** Outcomes the screen can explain. The code is all that a redirect carries. */
export type Notice =
  | 'signed_out' | 'bad_token' | 'expired' | 'cross_site' | 'rate_limited' | 'unavailable' | 'invalid_request'
  | 'inbox_saved' | 'slug_conflict' | 'inbox_refused'
  | 'ran' | 'run_failed' | 'replied' | 'rejected'
  | 'run_unavailable' | 'daily_limit' | 'too_long' | 'not_found' | 'stale' | 'busy' | 'closed' | 'no_text'

/** Back to the screen with a GET, so reloading never repeats a decision. */
export function backToScreen(notice?: Notice, cookie?: string): Response {
  const headers = new Headers({ Location: notice ? `${APPROVALS_PATH}?notice=${notice}` : APPROVALS_PATH, 'Cache-Control': 'no-store' })
  if (cookie) headers.append('Set-Cookie', cookie)
  return new Response(null, { status: 303, headers })
}
export const signedOut = () => backToScreen('signed_out', clearedCookie)

/** The posted form, or the refusal. Browsers send Origin with every form post, so a missing one is refused too. */
export async function sameOriginForm(request: Request): Promise<URLSearchParams | Response> {
  if (request.headers.get('origin') !== new URL(origin()).origin) return backToScreen('cross_site')
  if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return backToScreen('invalid_request')
  const body = await readBounded(request, MAX_FORM_BYTES)
  return body === null ? backToScreen('invalid_request') : new URLSearchParams(body)
}

/** The form again if it came from a signed-in screen: live cookie, and that session's CSRF token. */
export function operatorFormOf(request: Request, form: URLSearchParams): URLSearchParams | Response {
  const session = readSession(cookieOf(request))
  if (!session) return backToScreen('expired', clearedCookie)
  return same(form.get('csrf') ?? '', session.csrf) ? form : backToScreen('cross_site')
}

export async function operatorForm(request: Request): Promise<URLSearchParams | Response> {
  const form = await sameOriginForm(request)
  return form instanceof Response ? form : operatorFormOf(request, form)
}
