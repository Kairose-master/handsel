import { clientIp, rateLimited } from '@/lib/rate-limit'

/** POST a form: `token` signs the operator in, `action=sign_out` signs out. Always answers with a redirect to the screen. */
export async function POST(request: Request) {
  const [session, { isOperatorToken }] = await Promise.all([import('@/lib/pomi/operator-session'), import('@/lib/pomi/owner-request')])
  const form = await session.sameOriginForm(request)
  if (form instanceof Response) return form
  if (form.get('action') === 'sign_out') {
    const allowed = session.operatorFormOf(request, form)
    return allowed instanceof Response ? allowed : session.signedOut()
  }
  if (rateLimited(clientIp(request), { bucket: 'pomi-sign-in', windowMs: 60_000, max: 10 })) return session.backToScreen('rate_limited')
  return isOperatorToken(form.get('token')?.trim() ?? '')
    ? session.backToScreen(undefined, session.newSessionCookie())
    : session.backToScreen('bad_token')
}
