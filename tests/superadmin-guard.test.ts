/**
 * On an empty database, anyone may type ADMIN_EMAIL or the house address into
 * a sign-up form. Neither may make them the operator.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listAppFiles } from '../scripts/cf-split-build.mjs'
import { passwordProblem, provisionSuperAdmin } from '../scripts/provision-superadmin.mjs'

const ADMIN = 'operator@example.com'
const state = vi.hoisted(() => ({ rows: [] as unknown[][], cookie: undefined as string | undefined, writes: 0 }))

vi.mock('@/lib/db', () => {
  const select = () => {
    const chain: Record<string, unknown> = {}
    for (const m of ['from', 'where', 'orderBy', 'limit']) chain[m] = () => chain
    chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => {
      const next = state.rows.shift()
      return (next ? Promise.resolve(next) : Promise.reject(new Error('the database was reached'))).then(ok, bad)
    }
    return chain
  }
  const write = () => { state.writes++; throw new Error('the database was written') }
  return { db: { select, insert: write, update: write, delete: write, execute: write }, pool: { query: write } }
})
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => (state.cookie ? { value: state.cookie } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers(),
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
// The real limiter records each attempt in the database.
vi.mock('@/lib/auth-throttle', () => ({ authThrottled: async () => false, throttleIp: () => 'ip' }))
vi.mock('better-auth', () => ({ betterAuth: (options: unknown) => ({ options }) }))

/** The two rows getSession reads: the session, then its user. */
function signInAs(email: string, emailVerified: boolean) {
  state.cookie = 's1'
  state.rows = [[{ id: 's1', userId: 'u1', expiresAt: new Date(Date.now() + 60_000) }], [{ id: 'u1', email, emailVerified, name: 'n' }]]
}

beforeEach(() => {
  vi.stubEnv('ADMIN_EMAIL', ADMIN)
  Object.assign(state, { rows: [], cookie: undefined, writes: 0 })
})
afterEach(() => vi.unstubAllEnvs())

describe('isSuperAdmin', () => {
  it('needs the address and its verification', async () => {
    const { isSuperAdmin } = await import('@/lib/admin')
    expect(isSuperAdmin({ email: ADMIN, emailVerified: true })).toBe(true)
    expect(isSuperAdmin({ email: ADMIN, emailVerified: false })).toBe(false)
    expect(isSuperAdmin({ email: ADMIN } as never)).toBe(false)
    expect(isSuperAdmin({ email: 'other@example.com', emailVerified: true })).toBe(false)
    expect(isSuperAdmin(null)).toBe(false)
    vi.stubEnv('ADMIN_EMAIL', '')
    expect(isSuperAdmin({ email: '', emailVerified: true })).toBe(false)
  })

  it('is the only place that compares ADMIN_EMAIL to decide access', () => {
    const root = path.resolve(__dirname, '..')
    const readers = [...listAppFiles(root).map((f) => `app/${f}`), 'lib/admin.ts', 'lib/get-session.ts']
      .filter((f) => /\.tsx?$/.test(f) && readFileSync(path.join(root, f), 'utf8').includes('process.env.ADMIN_EMAIL'))
    expect(readers).toEqual(['lib/admin.ts'])
  })
})

/** Every superadmin server action, called with harmless arguments. */
const ACTIONS: Array<[string, () => Promise<unknown>]> = [
  ['getAccessMatrix', async () => (await import('@/app/actions/admin')).getAccessMatrix()],
  ['grantAccess', async () => (await import('@/app/actions/admin')).grantAccess('a@example.com', 'treasury')],
  ['revokeAccess', async () => (await import('@/app/actions/admin')).revokeAccess('u2', 'treasury')],
  ['getHouseWalletStatus', async () => (await import('@/app/actions/dogfood-jobs')).getHouseWalletStatus()],
  ['topUpHouseWallet', async () => (await import('@/app/actions/dogfood-jobs')).topUpHouseWallet()],
  ['postTestSuiteJobs', async () => (await import('@/app/actions/dogfood-jobs')).postTestSuiteJobs()],
  ['cancelPracticeJobs', async () => (await import('@/app/actions/dogfood-jobs')).cancelPracticeJobs()],
  ['getSeedJobsStatus', async () => (await import('@/app/actions/seed-jobs')).getSeedJobsStatus()],
  ['seedLaborMarketJobs', async () => (await import('@/app/actions/seed-jobs')).seedLaborMarketJobs()],
  ['postRepoJobAsHouse', async () => (await import('@/app/actions/repo-jobs')).postRepoJobAsHouse({} as never)],
]

describe('someone who signed up as ADMIN_EMAIL', () => {
  it.each(ACTIONS)('is refused by %s', async (_name, call) => {
    signInAs(ADMIN, false)
    await expect(call()).rejects.toThrow('Superadmin access required')
    expect(state.writes).toBe(0)
  })

  it('holds no permission without a grant row', async () => {
    const { requirePermission } = await import('@/lib/admin')
    signInAs(ADMIN, false)
    state.rows.push([])
    await expect(requirePermission('treasury')).rejects.toThrow('Admin access required')
    signInAs(ADMIN, true)
    await expect(requirePermission('treasury')).resolves.toMatchObject({ id: 'u1' })
  })

  it('cannot be granted a permission as an ordinary account', async () => {
    const { grantPermission } = await import('@/lib/admin')
    state.rows = [[{ id: 'u1', email: ADMIN }]]
    await expect(grantPermission(ADMIN, 'treasury', 'x')).rejects.toThrow('already the superadmin')
    expect(state.writes).toBe(0)
  })

  it('while the verified operator gets in', async () => {
    signInAs(ADMIN, true)
    state.rows.push([])
    const { getAccessMatrix } = await import('@/app/actions/admin')
    await expect(getAccessMatrix()).resolves.toMatchObject({ grants: [] })
  })
})

describe('admin APIs', () => {
  const routes = listAppFiles(path.resolve(__dirname, '..')).filter((f) => /^api\/admin\/.*route\.ts$/.test(f))

  it('all exist in this check', () => expect(routes.length).toBeGreaterThanOrEqual(15))

  it.each(routes)('%s refuses strangers and an unverified ADMIN_EMAIL on every method', async (rel) => {
    const route = (await import(/* @vite-ignore */ path.resolve(__dirname, '../app', rel))) as Record<string, unknown>
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) => typeof route[m] === 'function')
    expect(methods.length).toBeGreaterThan(0)
    for (const secret of ['', 'right']) {
      vi.stubEnv('CRON_SECRET', secret)
      for (const method of methods) {
        for (const signedIn of [false, true]) {
          state.cookie = undefined
          state.rows = []
          if (signedIn) signInAs(ADMIN, false)
          const res = await (route[method] as (r: Request) => Promise<Response>)(
            new Request(`https://handsel.example/${rel}`, { method, headers: { authorization: 'Bearer wrong' } }),
          )
          // 405 is a mutating operator route telling a GET to use POST.
          expect([401, 405, 503], `${method} ${rel}`).toContain(res.status)
          expect(state.writes).toBe(0)
        }
      }
    }
  }, 60_000)
})

describe('public sign-up', () => {
  const RESERVED = [ADMIN, ' Operator@Example.com ', 'faucet@handsel.internal', 'FAUCET@handsel.internal', 'guest-x@guest.handsel.local']

  it('reserves the operator and system addresses, and nothing else', async () => {
    const { isReservedSignupEmail } = await import('@/lib/reserved-emails')
    for (const email of RESERVED) expect(isReservedSignupEmail(email), email).toBe(true)
    for (const email of ['a@example.com', 'x@nothandsel.internal', '', undefined]) expect(isReservedSignupEmail(email)).toBe(false)
    vi.stubEnv('ADMIN_EMAIL', '')
    expect(isReservedSignupEmail(ADMIN)).toBe(false)
  })

  it.each(RESERVED)('/api/signup answers for %s as if it were taken', async (email) => {
    const { POST } = await import('@/app/api/signup/route')
    const body = JSON.stringify({ email, password: 'long-enough', name: 'n' })
    const res = await POST(new Request('https://handsel.example/api/signup', { method: 'POST', body }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'User already exists' })
    expect(state.writes).toBe(0)
  })

  it('/api/agents/register does not create the account', async () => {
    const { POST } = await import('@/app/api/agents/register/route')
    state.rows = [[]]
    const body = JSON.stringify({ email: ADMIN, password: 'long-enough', name: 'n' })
    const res = await POST(new Request('https://handsel.example/api/agents/register', { method: 'POST', body }))
    expect(res.status).toBe(401)
    expect(state.writes).toBe(0)
  })

  it('the connector consent screen does not create the account', async () => {
    const { approveConnector } = await import('@/app/actions/oauth')
    state.rows = [[{ id: 'c', redirectUris: ['https://client.example/cb'] }], []]
    const form = new FormData()
    const fields = { client_id: 'c', redirect_uri: 'https://client.example/cb', code_challenge: 'x', mode: 'create', email: ADMIN, password: 'long-enough' }
    for (const [key, value] of Object.entries(fields)) form.set(key, value)
    expect(await approveConnector(form)).toEqual({ error: 'That email already has an account — switch to Sign in.' })
    expect(state.writes).toBe(0)
  })

  it('has no second door through the Better Auth handler', async () => {
    const { auth } = await import('@/lib/auth')
    expect(auth.options.emailAndPassword.disableSignUp).toBe(true)
  })

  it('has no route that creates accounts without being listed here', () => {
    const root = path.resolve(__dirname, '..')
    const creators = listAppFiles(root).filter((f) => /\.insert\(user\)/.test(readFileSync(path.join(root, 'app', f), 'utf8')))
    // The GitHub callback only ever uses an address GitHub verified, or its own noreply one.
    expect(creators.sort()).toEqual([
      'actions/oauth.ts', 'api/agents/register/route.ts', 'api/github/oauth/callback/route.ts', 'api/signup/route.ts',
    ])
  })
})

describe('the house account', () => {
  it('is never a row that somebody can sign in to', async () => {
    const { isHouseOwner } = await import('@/lib/house-owner')
    const { sql, params } = new PgDialect().sqlToQuery(isHouseOwner()!)
    expect(sql).toBe('("user"."email" = $1 and "user"."password" is null)')
    expect(params).toEqual(['faucet@handsel.internal'])
    for (const f of ['lib/job-faucet.ts', 'lib/demo-run.ts', 'lib/demo-negotiation.ts', 'app/api/demo/plan/route.ts']) {
      const src = readFileSync(path.resolve(__dirname, '..', f), 'utf8')
      expect(src, f).toContain('isHouseOwner()')
      expect(src, f).not.toMatch(/eq\(user\.email, (FAUCET_EMAIL|BROKER_EMAIL|HOUSE_EMAIL|')/)
    }
  })
})

describe('scripts/provision-superadmin.mjs', () => {
  const PASSWORD = 'typed by the operator'
  function client(failOn?: string) {
    const calls: Array<{ text: string; values: unknown[] }> = []
    const query = async (text: string, values: unknown[] = []) => {
      calls.push({ text, values })
      if (failOn && text.includes(failOn)) throw new Error('boom')
      if (text.includes('to_regclass')) return { rows: [{ present: values[0] !== 'public.github_identities' }] }
      return { rows: [{ id: 'u1' }], rowCount: 2 }
    }
    return { calls, query }
  }

  it('verifies the account, replaces its password and revokes what the old owner held', async () => {
    const c = client()
    const { revoked } = await provisionSuperAdmin(c, { email: ADMIN, password: PASSWORD })
    expect(revoked).toEqual({ session: 2, oauth_codes: 2, oauth_tokens: 2 })
    expect(c.calls[0].text).toBe('BEGIN')
    expect(c.calls.at(-1)!.text).toBe('COMMIT')
    expect(JSON.stringify(c.calls)).not.toContain(PASSWORD)
    expect(await bcrypt.compare(PASSWORD, c.calls[1].values[2] as string)).toBe(true)
  })

  it('leaves no password for GitHub-only sign-in', async () => {
    const c = client()
    await provisionSuperAdmin(c, { email: ADMIN, password: null })
    expect(c.calls[1].values[2]).toBeNull()
  })

  it('changes nothing when a step fails or the password is unusable', async () => {
    const c = client('DELETE')
    await expect(provisionSuperAdmin(c, { email: ADMIN, password: PASSWORD })).rejects.toThrow('boom')
    expect(c.calls.at(-1)!.text).toBe('ROLLBACK')
    const untouched = client()
    await expect(provisionSuperAdmin(untouched, { email: ADMIN, password: 'short' })).rejects.toThrow('12')
    await expect(provisionSuperAdmin(untouched, { email: '', password: null })).rejects.toThrow('ADMIN_EMAIL')
    expect(untouched.calls).toEqual([])
    expect(passwordProblem('가'.repeat(25))).toContain('72 bytes')
  })
})
