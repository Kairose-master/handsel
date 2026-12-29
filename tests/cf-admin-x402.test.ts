/**
 * The admin Worker's two promises: a priced route on Cloudflare is charged in
 * Base Sepolia USDC or refused, and no admin API answers a stranger.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { cloudflareX402Network } from '@/lib/x402-network'
import { X402_RESOURCES } from '@/lib/x402-catalog'
import { isRouteFile } from '../scripts/cf-core-build.mjs'
import { groupOf, listAppFiles } from '../scripts/cf-split-build.mjs'

const query = vi.hoisted(() => vi.fn(() => { throw new Error('the database was reached') }))
vi.mock('@/lib/db', () => ({ db: { select: query, insert: query, update: query, delete: query }, pool: { query } }))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }))

const PAY_TO = '0x000000000000000000000000000000000000dEaD'
const READY = { HANDSEL_CF_CORE: '1', DATABASE_URL: 'postgres://test', X402_PAY_TO: PAY_TO, ONCHAIN_CHAIN: 'base-sepolia' }
const PRICED = X402_RESOURCES.map(({ route }) => {
  const [method, pattern] = route.split(' ')
  return [method, pattern.replace('*', 'agent_1-x')] as const
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
  query.mockClear()
})

async function call(method: string, pathname: string, env: Record<string, string | undefined> = {}, headers = {}) {
  const base = { CLOUDFLARE_ENV: undefined, VERCEL_ENV: undefined, CDP_API_KEY_ID: undefined, CDP_API_KEY_SECRET: undefined }
  for (const [key, value] of Object.entries({ ...base, ...READY, ...env })) vi.stubEnv(key, value)
  vi.resetModules()
  const { default: middleware } = await import('@/middleware')
  return middleware(new NextRequest(`https://handsel.example${pathname}`, { method, headers: { host: 'handsel.example', ...headers } }))
}

async function expectRefusal(res: Response, status: number, error: string) {
  expect(res.status).toBe(status)
  expect(res.headers.get('x-middleware-next')).toBeNull()
  expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(await res.json()).toEqual({ error })
}

describe('x402 on Cloudflare', () => {
  it.each(PRICED)('charges for %s %s in Base Sepolia USDC', async (method, pathname) => {
    for (const suffix of ['', '/']) {
      const res = await call(method, pathname + suffix)
      expect(res.status).toBe(402)
      expect(res.headers.get('x-middleware-next')).toBeNull()
      const { accepts } = await res.json()
      expect(accepts.length).toBeGreaterThan(0)
      for (const option of accepts) {
        expect(option.network).toBe('base-sepolia')
        expect(option.payTo.toLowerCase()).toBe(PAY_TO.toLowerCase())
      }
    }
  })

  it.each(PRICED)('refuses %s %s on mainnet, an unknown chain, or without a receiver', async (method, pathname) => {
    for (const chain of ['base', 'Base', ' base', 'mainnet']) {
      await expectRefusal(await call(method, pathname, { ONCHAIN_CHAIN: chain }), 503, 'x402_mainnet_disabled_on_cloudflare')
    }
    for (const payTo of [undefined, '', '0x123']) {
      await expectRefusal(await call(method, pathname, { X402_PAY_TO: payTo }), 503, 'x402_paywall_unconfigured')
    }
    await expectRefusal(await call(method, pathname, { DATABASE_URL: undefined }), 503, 'database_unconfigured')
  })

  it('refuses mainnet even for a request that carries a payment, without contacting a facilitator', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const res = await call('GET', '/api/market/index', { ONCHAIN_CHAIN: 'base' }, { 'x-payment': 'e30=' })
    expect(res.status).toBe(503)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not accept a malformed payment header', async () => {
    const res = await call('GET', '/api/market/index', {}, { 'x-payment': 'e30=' })
    expect(res.status).toBe(402)
    expect(res.headers.get('x-middleware-next')).toBeNull()
  })

  it('never forwards what the price map does not name', async () => {
    await expectRefusal(await call('HEAD', '/api/market/index'), 405, 'method_not_allowed')
    await expectRefusal(await call('POST', '/api/agents/a1/report'), 405, 'method_not_allowed')
    await expectRefusal(await call('GET', '/api/jobs/external'), 405, 'method_not_allowed')
    await expectRefusal(await call('POST', '/api/storefront/no-such-office/commission'), 404, 'unknown_priced_resource')
    await expectRefusal(await call('GET', '/api/agents/a%2Fb/report'), 404, 'unknown_priced_resource')
  })

  it('leaves free APIs alone whatever the x402 settings', async () => {
    const off = { X402_PAY_TO: undefined, DATABASE_URL: undefined, ONCHAIN_CHAIN: 'base', CLOUDFLARE_ENV: 'production' }
    for (const p of ['/api/mcp', '/api/tasks', '/api/agents/a1/card', '/api/storefront', '/api/storefront/commission/tok']) {
      expect((await call('GET', p, off)).headers.get('x-middleware-next'), p).toBe('1')
    }
  })

  it('pins the allowlist to the chains the app knows', () => {
    const line = readFileSync('lib/onchain/config.ts', 'utf8').split('\n').find((l) => l.includes('const CHAINS ='))!
    const names = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}')).split(',').map((e) => e.split(':')[0].trim().replace(/'/g, '')).filter(Boolean)
    expect(names).toContain('base')
    for (const name of names) expect(cloudflareX402Network(name), name).toBe(name === 'base' ? null : 'base-sepolia')
    expect(cloudflareX402Network(undefined)).toBe('base-sepolia')
  })
})

describe('x402 everywhere else', () => {
  it('still settles on mainnet, and is still free without a receiver in development', async () => {
    const vercel = { HANDSEL_CF_CORE: undefined, DATABASE_URL: undefined, ONCHAIN_CHAIN: 'base' }
    const paid = await call('GET', '/api/market/index', vercel)
    expect(paid.status).toBe(402)
    expect((await paid.json()).accepts[0].network).toBe('base')
    const free = await call('GET', '/api/market/index', { ...vercel, X402_PAY_TO: undefined })
    expect(free.headers.get('x-middleware-next')).toBe('1')
  })
})

describe('admin APIs in the admin Worker', () => {
  const shipped = listAppFiles(path.resolve(__dirname, '..'))
    .filter((rel) => isRouteFile(rel) && rel.startsWith('api/admin/') && groupOf(rel) === 'admin')

  it('are the three reviewed ones', () => {
    expect(shipped).toEqual(['api/admin/health/route.ts', 'api/admin/i18n/route.ts', 'api/admin/job-diag/route.ts'])
  })

  it.each(shipped)('%s refuses a stranger on every method before touching the database', async (rel) => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com')
    const route = (await import(/* @vite-ignore */ path.resolve(__dirname, '../app', rel))) as Record<string, unknown>
    const url = `https://handsel.example/${rel.replace('/route.ts', '')}?list=1`
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) => typeof route[m] === 'function')
    expect(methods.length).toBeGreaterThan(0)
    for (const secret of [undefined, 'right']) {
      vi.stubEnv('CRON_SECRET', secret)
      for (const method of methods) {
        const handler = route[method] as (request: Request) => Promise<Response>
        const res = await handler(new Request(url, { method, headers: { authorization: 'Bearer wrong' } }))
        expect([401, 503], `${method} ${rel}`).toContain(res.status)
      }
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('answer 503 without a database, before the handler', async () => {
    await expectRefusal(await call('GET', '/api/admin/health', { DATABASE_URL: undefined }), 503, 'database_unconfigured')
    expect((await call('GET', '/api/admin/health')).headers.get('x-middleware-next')).toBe('1')
  })
})
