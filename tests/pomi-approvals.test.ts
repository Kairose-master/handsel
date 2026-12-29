/**
 * `record-request` and the /trust/approvals screen on a deployment with no
 * Postgres and no model key. Any database use fails.
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ cookie: undefined as string | undefined, limited: false }))
vi.mock('@/lib/db', () => {
  const refuse = () => { throw new Error('Postgres was used') }
  return { pool: { query: refuse }, db: { select: refuse, insert: refuse, update: refuse } }
})
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => mocks.limited }))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => (mocks.cookie ? { value: mocks.cookie } : undefined) }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }))

import { GET as cardRoute } from '@/app/api/a2a/agents/[slug]/card.json/route'
import { POST as actionRoute } from '@/app/api/a2a/approvals/action/route'
import { isEditing } from '@/app/trust/approvals/auto-refresh'
import ApprovalsPage from '@/app/trust/approvals/page'
import { POST as sessionRoute } from '@/app/api/a2a/approvals/session/route'
import TrustPage from '@/app/trust/page'
import { newSessionCookie, readSession, SESSION_COOKIE } from '@/lib/pomi/operator-session'
import { ownerAct, ownerOverview } from '@/lib/pomi/owner'
import { OPERATOR_ID } from '@/lib/pomi/owner-request'
import { recordedRequest } from '@/lib/pomi/record-skill'
import { pomiStore } from '@/lib/pomi/storage'
import { openThread } from '@/lib/pomi/thread'
import { generateEd25519KeyPair, hashCanonical } from '@/lib/trust/envelope'
import { verifyReceipt } from '@/lib/trust/receipts'
import { loadRoutes } from '../scripts/cf-split-build.mjs'
import { durableNamespace } from './helpers/pomi-durable'

const ORIGIN = 'https://handsel.example'
const TOKEN = 'test-operator-token-0123456789'
const SLUG = 'handsel_front'
const CONTEXT = Symbol.for('__cloudflare-context__')
const globals = globalThis as unknown as Record<symbol, unknown>
const receiptKey = generateEd25519KeyPair()

beforeEach(() => {
  mocks.cookie = undefined
  mocks.limited = false
  globals[CONTEXT] = { env: { POMI_STORE: durableNamespace() } }
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('PUBLIC_ORIGIN', ORIGIN)
  vi.stubEnv('POMI_OWNER_TOKEN', TOKEN)
  vi.stubEnv('POMI_INBOX_SLUG', SLUG)
  vi.stubEnv('HANDSEL_RECEIPT_SIGNING_KEY', receiptKey.privateKeyPem)
  vi.stubGlobal('fetch', () => { throw new Error('Network was used') })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  delete globals[CONTEXT]
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function hold(input: { requestId?: string; text?: string; userId?: string; poppy?: true } = {}) {
  const store = await pomiStore()
  const { requestId = 'm1', text = 'Please book a table', userId = OPERATOR_ID } = input
  const thread = openThread(
    {
      id: `task_${hashCanonical(requestId).slice(0, 8)}`, channel: input.poppy ? 'poppy' : 'a2a', slug: SLUG, userId, agentId: SLUG, agentName: 'Front desk',
      caller: input.poppy ? JSON.stringify(['https://operator.example/client.json', 'user-1']) : 'https://caller.example/card.json', callerName: 'Caller', contextId: 'c', passport: 'not_checked', requestId, text,
    },
    Date.now(),
  )
  return (await store.create(thread)).thread
}
const stored = async (id: string) => (await (await pomiStore()).get(id))!

describe('record-request', () => {
  it('runs only on approval, signs what was approved, and waits for the second approval', async () => {
    const { id } = await hold()
    expect(await stored(id)).toMatchObject({ state: 'held', draft: null, run: null })
    const ran = await ownerAct(OPERATOR_ID, id, { action: 'run', revision: 1 })
    if (!ran.ok) throw new Error(ran.code)
    expect(ran.thread).toMatchObject({ state: 'reply_held', runError: null })
    expect(ran.thread.turns).toHaveLength(1) // nothing left yet

    const reply = JSON.parse(ran.thread.draft!)
    expect(reply).toMatchObject({ status: 'recorded', result: { recorded: true, modelRun: false, requestCarriedOut: false, moneyMoved: false } })
    expect(reply.receipt).toMatchObject({ action: 'record-request', target: `${ORIGIN}/api/a2a/agents/${SLUG}`, status: 'completed' })
    // The sender rebuilds the hash from what it sent.
    const reqHash = hashCanonical({ threadId: id, revision: 1, messages: [{ id: 'm1', text: 'Please book a table' }] })
    expect(
      verifyReceipt(reply.receipt, { requestId: 'm1', reqHash, nonce: reply.receipt.nonce }, { trustedServerKeys: [receiptKey.publicKeyPem] }),
    ).toMatchObject({ valid: true, correlated: true, signerPinned: true })
    expect(reply.receipt.resultHash).toBe(hashCanonical(reply.result))

    // The record outlives the draft, even when the owner sends other words.
    await ownerAct(OPERATOR_ID, id, { action: 'reply', revision: 1, text: 'My own words' })
    expect(await stored(id)).toMatchObject({ state: 'answered', draft: null, receipts: [{ revision: 1, receipt: reply.receipt }] })
  })

  it('keeps the signature valid when the message id holds invisible characters', async () => {
    const { id } = await hold({ requestId: 'id\u202e\u200b한글\ud800' })
    const ran = await ownerAct(OPERATOR_ID, id, { action: 'run', revision: 1 })
    if (!ran.ok) throw new Error(ran.code)
    expect(ran.thread.draft).toMatch(/^[\n\x20-\x7e]*$/)
    const { receipt } = JSON.parse(ran.thread.draft!)
    expect(verifyReceipt(receipt, { reqHash: hashCanonical(recordedRequest(ran.thread)) })).toMatchObject({ valid: true })
  })

  it.each([['missing', ''], ['malformed', 'not a pem']])('fails closed when the signing key is %s, and the card stops offering it', async (_, key) => {
    await submit('inbox', { slug: SLUG, name: 'Front desk', reachable: 'true' })
    const skills = async () =>
      (await (await cardRoute(new Request(ORIGIN), { params: Promise.resolve({ slug: SLUG }) })).json()).skills as { id: string; description: string }[]
    expect(await skills()).toMatchObject([{ id: 'record-request', description: expect.stringMatching(/does not run an AI model.*does not move money/) }])

    vi.stubEnv('HANDSEL_RECEIPT_SIGNING_KEY', key)
    const { id } = await hold()
    expect(await ownerAct(OPERATOR_ID, id, { action: 'run', revision: 1 })).toEqual({ ok: false, code: 'run_unavailable' })
    expect(await stored(id)).toMatchObject({ state: 'held', run: null, draft: null })
    expect((await ownerOverview(OPERATOR_ID)).skill).toBeNull()
    expect(await skills()).toMatchObject([{ id: 'owner-text-reply' }])
  })
})

/* ── The screen ────────────────────────────────────────────────────────── */

const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}/api/a2a/approvals/${path}`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  })
const signIn = async (token: string, headers?: Record<string, string>) => sessionRoute(post('session', { token }, headers))
const valueOf = (setCookie: string) => /^[^=]+=([^;]*)/.exec(setCookie)![1]
const live = valueOf(newSessionCookieFor(TOKEN))
function newSessionCookieFor(token: string, now?: number) {
  const before = process.env.POMI_OWNER_TOKEN
  process.env.POMI_OWNER_TOKEN = token
  try {
    return newSessionCookie(now)
  } finally {
    if (before === undefined) delete process.env.POMI_OWNER_TOKEN
    else process.env.POMI_OWNER_TOKEN = before
  }
}
async function submit(action: string, fields: Record<string, string>, over: { cookie?: string; csrf?: string; headers?: Record<string, string> } = {}) {
  const cookie = over.cookie ?? live
  const csrf = over.csrf ?? readSession(live)!.csrf
  const response = await actionRoute(post('action', { action, csrf, ...fields }, { cookie: `other=1; ${SESSION_COOKIE}=${cookie}`, ...over.headers }))
  expect(response.status).toBe(303)
  return new URL(response.headers.get('location')!, ORIGIN).searchParams.get('notice')
}
const screen = async (cookie?: string, notice?: string) => {
  mocks.cookie = cookie
  return renderToStaticMarkup(await ApprovalsPage({ searchParams: Promise.resolve({ notice }) }))
}

describe('sign-in', () => {
  it('exchanges the token for a hardened cookie that does not contain it', async () => {
    const response = await signIn(TOKEN)
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/trust/approvals')
    const cookie = response.headers.get('set-cookie')!
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=28800']) expect(cookie).toContain(attribute)
    expect(cookie).toMatch(/^__Host-/)
    expect(cookie).not.toContain(TOKEN)
    expect(readSession(valueOf(cookie))).toEqual({ csrf: expect.any(String) })
  })

  it('refuses a wrong or unset token, another origin, and too many tries, without a cookie', async () => {
    const refused = async (response: Response, notice: string) => {
      expect(response.headers.get('location')).toBe(`/trust/approvals?notice=${notice}`)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
    await refused(await signIn('wrong'), 'bad_token')
    await refused(await signIn(''), 'bad_token')
    await refused(await signIn(TOKEN, { origin: 'https://evil.example' }), 'cross_site')
    await refused(await signIn(TOKEN, { origin: 'null' }), 'cross_site')
    mocks.limited = true
    await refused(await signIn(TOKEN), 'rate_limited')
    mocks.limited = false
    vi.stubEnv('POMI_OWNER_TOKEN', '')
    await refused(await signIn(''), 'bad_token')
  })

  it('rejects forged, expired and rotated-out sessions', () => {
    const now = Date.now()
    expect(readSession(live, now)).not.toBeNull()
    expect(readSession(live, now + 8 * 3_600_000 + 1_000)).toBeNull()
    const [expires, id, signature] = live.split('.')
    expect(readSession(`${Number(expires) + 9}.${id}.${signature}`)).toBeNull()
    for (const bad of [undefined, '', 'x', `${expires}.${id}.`, `${live}x`]) expect(readSession(bad)).toBeNull()
    vi.stubEnv('POMI_OWNER_TOKEN', 'rotated')
    expect(readSession(live)).toBeNull()
    vi.stubEnv('POMI_OWNER_TOKEN', '')
    expect(readSession(live)).toBeNull()
  })

  it('signs out only from the screen itself', async () => {
    const out = (csrf: string) => sessionRoute(post('session', { action: 'sign_out', csrf }, { cookie: `${SESSION_COOKIE}=${live}` }))
    expect((await out('nope')).headers.get('set-cookie')).toBeNull()
    expect((await out(readSession(live)!.csrf)).headers.get('set-cookie')).toContain('Max-Age=0')
  })
})

describe('the screen', () => {
  it('is served, with its form handlers, by the Cloudflare Worker that has the store', async () => {
    const routes = await loadRoutes()
    const html = (await screen()) + (await screen(live))
    const actions = [...html.matchAll(/<form [^>]*action="([^"]+)"/g)].map((m) => m[1])
    expect(new Set(actions)).toEqual(new Set(['/api/a2a/approvals/session', '/api/a2a/approvals/action']))
    for (const path of ['/trust/approvals', '/api/a2a/poppy/client.json', '/api/a2a/poppy/keys.json', ...actions]) {
      expect(routes.find((route) => new RegExp(route.pattern).test(path))?.group, path).toBe('pages')
    }
  })

  it('refreshes itself only when signed in, and not over text being written', async () => {
    expect(await screen()).not.toContain('자동 새로고침')
    const html = await screen(live)
    for (const text of ['자동 새로고침 켜짐', '일시정지', '지금 새로고침']) expect(html).toContain(text)

    const untouched = { value: 'handsel_front', defaultValue: 'handsel_front' } // a suggested value is not unsaved text
    const focused = (field: boolean) => ({ matches: () => field })
    expect(isEditing(null, [])).toBe(false)
    expect(isEditing(focused(false), [untouched])).toBe(false)
    expect(isEditing(focused(true), [untouched])).toBe(true)
    expect(isEditing(focused(false), [untouched, { value: '답변', defaultValue: '' }])).toBe(true)
  })

  it('offers the AI draft with its daily use, and says so when the day is used up', async () => {
    const ai = { run: async () => ({ response: 'AI 초안' }) }
    globals[CONTEXT] = { env: { POMI_STORE: durableNamespace(), AI: ai } }
    vi.stubEnv('POMI_WORKERS_AI_DAILY_CAP', '1')
    const { id } = await hold()
    expect(await screen(live)).toContain('오늘 0/1회 사용했습니다')
    expect(await submit('run', { id, revision: '1' })).toBe('ran')
    const html = await screen(live)
    expect(html).toContain('AI 초안')
    expect(html).not.toContain('value="run"')
    expect(html).toContain('횟수를 모두 썼습니다')
    expect(await submit('run', { id, revision: '1' })).toBe('daily_limit')
    expect(await submit('send_draft', { id, revision: '1' })).toBe('replied')
  })

  it('is linked from /trust', () => {
    expect(renderToStaticMarkup(TrustPage())).toContain('href="/trust/approvals"')
  })

  it('shows a signed-out visitor the form and no data', async () => {
    await hold({ text: 'Private request text' })
    for (const cookie of [undefined, 'forged', `${live}x`]) {
      const html = await screen(cookie)
      expect(html).toContain('name="token"')
      expect(html).not.toContain('Private request text')
      expect(html).not.toContain('caller.example')
      expect(html).not.toContain('name="csrf"')
    }
  })

  it('opens an inbox, runs a hold and sends the draft, in two approvals', async () => {
    expect(await screen(live)).toContain(`value="${SLUG}"`) // suggested from POMI_INBOX_SLUG
    expect(await submit('inbox', { slug: SLUG, name: 'Front desk', reachable: 'true' })).toBe('inbox_saved')
    const { id } = await hold({ text: '<b>Hello</b>' })
    let html = await screen(live)
    expect(html).toContain('&lt;b&gt;Hello&lt;/b&gt;')
    const run = /<button (?=[^>]*value="run")[^>]*>/.exec(html)![0]
    expect(run).toContain('type="submit"')
    expect(run).toContain('name="action"')
    expect(html).not.toContain('value="send_draft"')
    expect(html).not.toContain(TOKEN)

    expect(await submit('run', { id, revision: '1' })).toBe('ran')
    expect(await stored(id)).toMatchObject({ state: 'reply_held' })
    html = await screen(live, 'ran')
    expect(html).toContain('아직 전송되지 않았습니다')
    expect(html).toContain('value="send_draft"')
    expect(await submit('send_draft', { id, revision: '1' })).toBe('replied')
    expect((await stored(id)).turns.at(-1)).toMatchObject({ role: 'assistant', human: false })
    expect(await submit('reject', { id, revision: '1' })).toBe('closed')
  })

  it('sends own text, never the draft in its place, and rejects', async () => {
    const { id } = await hold()
    await submit('run', { id, revision: '1' })
    expect(await submit('reply', { id, revision: '1', text: '  ' })).toBe('no_text')
    expect(await stored(id)).toMatchObject({ state: 'reply_held' })
    expect(await submit('reply', { id, revision: '1', text: '직접 쓴\r\n답변' })).toBe('replied')
    expect((await stored(id)).turns.at(-1)).toMatchObject({ text: '직접 쓴\n답변', human: true })
    const other = await hold({ requestId: 'm2', poppy: true })
    expect(await screen(live)).toContain('https://operator.example/client.json · user-1')
    expect(await submit('reject', { id: other.id, revision: '1' })).toBe('rejected')
    expect(await stored(other.id)).toMatchObject({ state: 'rejected' })
  })

  it('refuses a write without the origin, the CSRF token or a live session', async () => {
    const { id } = await hold()
    const fields = { id, revision: '1', text: 'x' }
    expect(await submit('reply', fields, { headers: { origin: 'https://evil.example' } })).toBe('cross_site')
    expect(await submit('reply', fields, { csrf: '' })).toBe('cross_site')
    expect(await submit('reply', fields, { csrf: '한'.repeat(43) })).toBe('cross_site')
    expect(await submit('reply', fields, { csrf: readSession(valueOf(newSessionCookieFor(TOKEN)))!.csrf })).toBe('cross_site') // another session's
    expect(await submit('reply', fields, { cookie: 'forged' })).toBe('expired')
    expect(await submit('reply', fields, { headers: { 'content-type': 'text/plain' } })).toBe('invalid_request')
    const noOrigin = post('action', { action: 'reply', csrf: readSession(live)!.csrf, ...fields }, { cookie: `${SESSION_COOKIE}=${live}` })
    noOrigin.headers.delete('origin')
    expect((await actionRoute(noOrigin)).headers.get('location')).toContain('cross_site')
    expect(await stored(id)).toMatchObject({ state: 'held', revision: 1 })
  })

  it("explains stale and foreign threads and missing storage, and ignores a notice it doesn't know", async () => {
    const { id } = await hold()
    expect(await submit('run', { id, revision: '7' })).toBe('stale')
    const foreign = await hold({ requestId: 'm3', userId: 'someone-else' })
    expect(await submit('run', { id: foreign.id, revision: '1' })).toBe('not_found')
    expect(await submit('launch', { id, revision: '1' })).toBe('invalid_request')
    vi.stubEnv('HANDSEL_RECEIPT_SIGNING_KEY', '')
    expect(await submit('run', { id, revision: '1' })).toBe('run_unavailable')
    expect(await screen(live)).not.toContain('value="run"')
    globals[CONTEXT] = { env: {} }
    expect(await submit('run', { id, revision: '1' })).toBe('unavailable')
    expect(await screen(live, 'constructor')).toContain('저장소에 연결할 수 없어')
  })
})
