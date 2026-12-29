/**
 * Turning on DATABASE_URL, with an empty or a broken Postgres behind it, must
 * not take away what the Durable Objects already serve.
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const HOST = 'ep-secret-host.neon.tech'
const mocks = vi.hoisted(() => ({
  uses: 0,
  agent: null as Record<string, unknown> | null,
  down: false,
  cookie: undefined as string | undefined,
  user: 'user-1' as string | null,
}))
vi.mock('@/lib/db', () => {
  const answer = async () => {
    mocks.uses++
    if (!mocks.down) return mocks.agent ? [mocks.agent] : []
    // The shape of a Drizzle error over a pg one.
    throw Object.assign(new Error('Failed query: select 1\nparams: secret-session-id'), {
      query: 'select 1',
      params: ['secret-session-id'],
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND ep-secret-host.neon.tech'), { code: 'ENOTFOUND' }),
    })
  }
  // Runs when awaited, as a Drizzle query does.
  const where = () => ({ then: (...then: Parameters<Promise<unknown>['then']>) => answer().then(...then), orderBy: () => Object.assign({ then: (...then: Parameters<Promise<unknown>['then']>) => answer().then(...then) }, { limit: answer }) })
  return {
    pool: { query: answer },
    db: { select: () => ({ from: () => ({ where }) }), insert: () => ({ values: answer }), update: () => ({ set: () => ({ where: answer }) }) },
  }
})
vi.mock('@/lib/crypto', () => ({
  decryptSecret: (s: string) => { if (s !== 'enc') throw new Error('bad key'); return 'model-key' },
  encryptSecret: (s: string) => s,
}))
vi.mock('@/lib/get-session', () => ({ getSession: async () => (mocks.user ? { user: { id: mocks.user } } : null) }))
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => (mocks.cookie ? { value: mocks.cookie } : undefined) }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }))

import { GET as poppyJson } from '@/app/.well-known/poppy.json/route'
import { GET as platformCard } from '@/app/api/a2a/agent-card/route'
import { GET as inboxCardRoute } from '@/app/api/a2a/agents/[slug]/card.json/route'
import { GET as holdsRoute } from '@/app/api/a2a/holds/route'
import { POST as inboxRoute } from '@/app/api/a2a/inbox/route'
import { GET as callgraphRoute } from '@/app/api/callgraph/[taskId]/route'
import { GET as mandatesRoute } from '@/app/api/mandates/route'
import { GET as receiptRoute } from '@/app/api/receipts/[id]/route'
import AuthorizePage from '@/app/oauth/authorize/page'
import { scheduleRefresh } from '@/app/trust/approvals/auto-refresh'
import ApprovalsPage from '@/app/trust/approvals/page'
import { describeError, describeRunError } from '@/lib/db/describe-error'
import { newSessionCookie, SESSION_COOKIE } from '@/lib/pomi/operator-session'
import { ownerAct, ownerOverview, setInboxReachable } from '@/lib/pomi/owner'
import { OPERATOR_ID } from '@/lib/pomi/owner-request'
import { pomiStore } from '@/lib/pomi/storage'
import { openThread } from '@/lib/pomi/thread'
import { durableNamespace } from './helpers/pomi-durable'
import { bindCloudflare, trustNamespace, unbindCloudflare } from './helpers/trust-durable'

const ORIGIN = 'https://handsel.example'
const SLUG = 'handsel_front'
const run = vi.fn()
const logged = () => vi.mocked(console.error).mock.calls.map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${JSON.stringify(a)}` : String(a))).join(' ')).join('\n')

beforeEach(async () => {
  Object.assign(mocks, { uses: 0, agent: null, down: false, user: 'user-1' })
  run.mockReset().mockResolvedValue({ response: 'AI draft' })
  mocks.cookie = undefined
  bindCloudflare({ POMI_STORE: durableNamespace(), TRUST_STORE: trustNamespace(), AI: { run } })
  vi.stubEnv('PUBLIC_ORIGIN', ORIGIN)
  vi.stubEnv('POMI_OWNER_TOKEN', 'test-operator-token')
  vi.stubEnv('POMI_INBOX_SLUG', SLUG)
  vi.stubEnv('POPPY_ALLOWED_OPERATORS', 'https://operator.example/client.json')
  vi.stubEnv('POMI_WORKERS_AI_DAILY_CAP', '4')
  vi.stubEnv('HANDSEL_RECEIPT_SIGNING_KEY', '')
  vi.stubEnv('ERC8004_IDENTITY_ADDRESS', '')
  vi.stubEnv('DATABASE_URL', '')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // What production holds today, written before there is a database.
  await setInboxReachable(OPERATOR_ID, SLUG, true, { slug: SLUG, name: 'Front desk' })
  await hold('task_operator', OPERATOR_ID, SLUG, SLUG)
  vi.stubEnv('DATABASE_URL', `postgres://user:password@${HOST}/db`)
})
afterEach(() => {
  unbindCloudflare()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function hold(id: string, userId: string, slug: string, agentId: string) {
  await (await pomiStore()).create(
    openThread(
      { id, channel: 'a2a', slug, userId, agentId, agentName: 'Front desk', caller: 'https://caller.example/card.json', callerName: 'Caller', contextId: 'c', passport: 'not_checked', requestId: id, text: 'Hello there' },
      Date.now(),
    ),
  )
}
const screen = async () => {
  mocks.cookie = newSessionCookie().slice(SESSION_COOKIE.length + 1).split(';')[0]
  return renderToStaticMarkup(await ApprovalsPage({ searchParams: Promise.resolve({}) }))
}
const usable = { userId: 'user-1', name: 'Ada', description: null, runtimeType: 'cloud', cloudBaseUrl: 'https://model.example/v1', cloudApiKeyEnc: 'enc' }

describe.each([['an empty Postgres', false], ['a Postgres that is down', true]])('the operator with %s', (_name, down) => {
  beforeEach(() => void (mocks.down = down))

  it('keeps the inbox, the held request, the screen, the cards and poppy.json, without one query', async () => {
    expect(await (await pomiStore()).inbox(SLUG)).toMatchObject({ reachable: true, userId: OPERATOR_ID })
    const html = await screen()
    for (const text of ['처리할 요청 1건', 'Hello there', SLUG, '자동 새로고침 켜짐']) expect(html).toContain(text)
    expect((await poppyJson()).status).toBe(200)
    expect((await (await platformCard()).json()).skills.at(-1).id).toBe('workers-ai-reply')
    expect((await inboxCardRoute(new Request(ORIGIN), { params: Promise.resolve({ slug: SLUG }) })).status).toBe(200)
    expect(mocks.uses).toBe(0)
  })

  it('still drafts with Workers AI between the two approvals', async () => {
    const act = (input: Parameters<typeof ownerAct>[2]) => ownerAct(OPERATOR_ID, 'task_operator', input)
    expect(await act({ action: 'run', revision: 1 })).toMatchObject({ ok: true, thread: { state: 'reply_held', draft: 'AI draft' } })
    expect((await (await pomiStore()).get('task_operator'))!.turns).toHaveLength(1)
    expect(await act({ action: 'reply', revision: 1 })).toMatchObject({ ok: true, thread: { state: 'answered' } })
    const graph = await callgraphRoute(new Request(ORIGIN), { params: Promise.resolve({ taskId: 'task_operator' }) })
    expect((await graph.json()).events.map((e: { eventType: string }) => e.eventType).sort()).toEqual(['pomi.reply', 'pomi.run'])
    expect(mocks.uses).toBe(0)
  })
})

describe("a signed-up user's agent", () => {
  const skillNow = async () => (await ownerOverview('user-1')).skills['agent-1']?.id
  const open = async () => {
    mocks.agent = usable
    const inbox = await setInboxReachable('user-1', 'agent-1', true, { slug: SLUG })
    if (typeof inbox === 'string') throw new Error(inbox)
    await hold('task_user', 'user-1', inbox.slug, 'agent-1')
    return inbox
  }

  it('gets an inbox of its own, never the slug it asked for, and only if it is theirs', async () => {
    expect(await open()).toMatchObject({ userId: 'user-1', agentName: 'Ada', slug: expect.stringMatching(/^handsel_[0-9a-f]{12}$/) })
    expect(await setInboxReachable('user-2', 'agent-1', true)).toBe('not_found')
    expect((await ownerOverview('user-1')).threads.map((t) => t.id)).toEqual(['task_user'])
  })

  it.each<[string, Record<string, unknown> | null]>([
    ['is gone', null],
    ['belongs to someone else', { ...usable, userId: 'user-2' }],
    ['is not on the cloud runtime', { ...usable, runtimeType: 'platform' }],
    ['has no key', { ...usable, cloudApiKeyEnc: null }],
    ['has a key that no longer decrypts', { ...usable, cloudApiKeyEnc: 'other' }],
  ])('answers with its own model only when it can: not when it %s', async (_name, agent) => {
    await open()
    expect(await skillNow()).toBe('agent-text-task')
    mocks.agent = agent
    expect(await skillNow()).toBe('workers-ai-reply')
    expect(await ownerAct('user-1', 'task_user', { action: 'run', revision: 1 })).toMatchObject({ thread: { draft: 'AI draft' } })
  })

  it('is not handed to another model while the database is down', async () => {
    await open()
    mocks.down = true
    expect(await ownerAct('user-1', 'task_user', { action: 'run', revision: 1 })).toEqual({ ok: false, code: 'run_unavailable' })
    expect(run).not.toHaveBeenCalled()
    expect((await (await pomiStore()).get('task_user'))!.state).toBe('held')
  })

  it('cannot use up the runs the operator needs', async () => {
    await open()
    mocks.agent = null
    const act = () => ownerAct('user-1', 'task_user', { action: 'run', revision: 1 })
    expect([(await act()).ok, (await act()).ok]).toEqual([true, true])
    expect(await act()).toEqual({ ok: false, code: 'daily_limit' })
    expect(await ownerAct(OPERATOR_ID, 'task_operator', { action: 'run', revision: 1 })).toMatchObject({ ok: true })
  })

  it('can be opened only with the database, and closed without it', async () => {
    await open()
    mocks.down = true
    const post = (reachable: boolean) =>
      inboxRoute(new Request(`${ORIGIN}/api/a2a/inbox`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'agent-1', reachable }) }))
    expect((await post(true)).status).toBe(503)
    const closed = await post(false)
    expect(await closed.json()).toMatchObject({ reachable: false, agentName: 'Ada' })
  })
})

describe('Postgres as the only store, and down', () => {
  beforeEach(() => {
    bindCloudflare({ POMI_REPLAY_DB: { prepare() {} } })
    mocks.down = true
  })

  it('closes each feature by itself and logs no secret', async () => {
    const params = Promise.resolve({ taskId: 't', id: 'r', slug: SLUG })
    const statuses = await Promise.all([
      platformCard(), poppyJson(), inboxCardRoute(new Request(ORIGIN), { params }), holdsRoute(new Request(ORIGIN)),
      mandatesRoute(new Request(ORIGIN)), receiptRoute(new Request(ORIGIN), { params }), callgraphRoute(new Request(ORIGIN), { params }),
    ])
    expect(statuses.map((r) => r.status)).toEqual([200, 404, 503, 503, 503, 503, 503])
    const html = await screen()
    expect(html).toContain('저장소에 연결할 수 없어')
    const consent = renderToStaticMarkup(await AuthorizePage({ searchParams: Promise.resolve({ client_id: 'c', redirect_uri: 'https://x.example', response_type: 'code' }) }))
    expect(consent).toContain('temporarily unavailable')
    expect(logged()).toContain('ENOTFOUND')
    for (const text of [logged(), html, consent]) expect(text).not.toMatch(/secret|hunter2|neon\.tech|postgres:/)
  })

  it('does not poll it from the approval screen', async () => {
    const html = await screen()
    expect(html).toContain('이 화면으로 돌아올 때 새로고침')
    expect(html).not.toContain('자동 새로고침 켜짐')
  })
})

describe('scheduleRefresh', () => {
  it('uses a timer only when told it may poll', () => {
    vi.useFakeTimers()
    const page = new EventTarget() as unknown as Document
    const refresh = vi.fn()
    const stopPolling = scheduleRefresh(true, refresh, page)
    vi.advanceTimersByTime(30_000)
    expect(refresh).toHaveBeenCalledTimes(3)
    stopPolling()

    refresh.mockClear()
    const stop = scheduleRefresh(false, refresh, page)
    vi.advanceTimersByTime(3_600_000)
    expect(refresh).not.toHaveBeenCalled()
    page.dispatchEvent(new Event('visibilitychange'))
    expect(refresh).toHaveBeenCalledTimes(1)
    stop()
    page.dispatchEvent(new Event('visibilitychange'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('describeError', () => {
  it('reduces database errors to a code and strips URLs from the rest', () => {
    const denied = Object.assign(new Error('password authentication failed for user "neondb_owner"'), { code: '28P01' })
    expect(describeError(denied)).toBe('connection or query failed (28P01)')
    expect(describeRunError(denied)).toBe('The database is unavailable.')
    expect(describeError(new Error('cannot reach postgres://user:password@h/db now'))).toBe('cannot reach [url] now')
    const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })
    expect(describeRunError(refused)).toBe('fetch failed') // the model's endpoint, not the database
    expect(describeError(refused)).toBe('connection or query failed (ECONNREFUSED)')
    expect(describeRunError(new Error('Workers AI returned no text.'))).toBe('Workers AI returned no text.')
  })
})
