import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { cloudflareCoreGate, isCloudflareCoreBuild, isCoreAllowedPath, isPricedPath } from '@/lib/cf-core-gate'
import { X402_RESOURCES } from '@/lib/x402-catalog'

const ON = { HANDSEL_CF_CORE: '1' }
const CORE = [
  '/', '/start', '/start/', '/trust', '/dashboard', '/dashboard/x', '/sign-in', '/sign-up',
  '/.well-known/agent.json', '/api/mcp', '/api/a2a', '/api/receipts/verify', '/api/mandates',
  '/api/callgraph/x', '/api/harness/hanul', '/api/x402/catalog', '/api/auth/session', '/api/me',
  '/api/signin', '/api/signout', '/api/signup', '/api/agents/abc/card', '/api/agents/abc/card/',
  '/.well-known/receipt-keys.json', '/admin', '/admin/access', '/admin/treasury',
  '/api/admin/health', '/api/admin/i18n', '/api/admin/job-diag',
  '/api/agents/abc/report', '/api/jobs/external', '/api/market/index', '/api/storefront/venture-lab/commission',
]
const EXCLUDED = [
  '/administrator', '/api', '/api/admin', '/api/admin/migrate', '/api/admin/healthy', '/api/admin/set-faucet-key',
  '/api/agents/abc/report/x', '/api/agents/abc/card/x', '/api/jobs', '/api/jobs/external/x', '/api/storefront/a/b/commission',
  '/api/agents/a/b/card', '/api/cron/settle', '/api/media', '/startup', '/trusted', '/icons',
  '/api/admin/logo.png', '/api/media.json', '/api/market', '/api/webhooks/instagram', '/api/mail/inbound',
]
const STATIC = [
  '/_next/static/chunks/a.js', '/_next/image', '/favicon.ico', '/robots.txt', '/sitemap.xml', '/icon',
  '/icon.svg', '/apple-icon', '/apple-icon.png', '/dept/research.png', '/site.webmanifest', '/f/a.woff2', '/a.css',
]

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('cloudflareCoreGate', () => {
  it('is on only for exactly "1"', () => {
    expect(isCloudflareCoreBuild(ON)).toBe(true)
    for (const v of [undefined, '', '0', 'true']) expect(isCloudflareCoreBuild({ HANDSEL_CF_CORE: v })).toBe(false)
  })

  it.each([...CORE, ...EXCLUDED, ...STATIC])('flag off never blocks %s', (p) => {
    expect(cloudflareCoreGate(p, {})).toBeNull()
  })

  it.each([...CORE, ...STATIC])('flag on allows %s', (p) => {
    expect(cloudflareCoreGate(p, ON)).toBeNull()
  })

  it.each(EXCLUDED)('flag on blocks %s', (p) => {
    expect(cloudflareCoreGate(p, ON)).toBe(503)
  })

  it('knows every priced route as priced, so the middleware charges for it', () => {
    const priced = X402_RESOURCES.map((r) => r.route.split(' ')[1].replace('*', 'x'))
    expect(priced.length).toBeGreaterThan(0)
    expect(priced.filter((p) => !isPricedPath(p) || !isCoreAllowedPath(p))).toEqual([])
    for (const free of ['/api/agents/a/card', '/api/storefront', '/api/storefront/commission/tok']) expect(isPricedPath(free)).toBe(false)
  })
})

describe('middleware', () => {
  async function call(pathname: string, flag: string | undefined, host = 'handsel.example', accept?: string) {
    vi.stubEnv('HANDSEL_CF_CORE', flag)
    vi.stubEnv('X402_PAY_TO', undefined)
    vi.stubEnv('CLOUDFLARE_ENV', 'production')
    vi.resetModules()
    const { default: middleware } = await import('@/middleware')
    return middleware(new NextRequest(`https://${host}${pathname}`, { headers: { host, ...(accept ? { accept } : {}) } }))
  }

  it('refuses an excluded path with the explicit 503', async () => {
    const res = await call('/startup', '1')
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('3600')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({
      error: 'unavailable_on_cloudflare',
      message: '이 경로는 Cloudflare 배포에 포함되지 않았습니다.',
    })
  })

  const SAFARI = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

  it('answers a browser page request with a self-contained Korean page', async () => {
    const res = await call('/startup', '1', undefined, SAFARI)
    expect(res.status).toBe(503)
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('Retry-After')).toBe('3600')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const html = new TextDecoder('utf-8', { fatal: true }).decode(await res.arrayBuffer())
    expect(html).toContain('<html lang="ko">')
    expect(html).toContain('name="viewport" content="width=device-width')
    expect(html).toContain('지금은 이 페이지를 열 수 없습니다')
    expect(html).toContain('href="/"')
    expect(html).toContain('href="/start"')
    expect(html).not.toMatch(/<script|<link|<img|src=|url\(|@import|https?:/i)
  })

  it.each([
    ['/api/admin/migrate', SAFARI],
    ['/api/admin/migrate', undefined],
    ['/startup', undefined],
    ['/startup', '*/*'],
    ['/startup', 'application/json'],
  ])('keeps UTF-8 JSON for %s with Accept %s', async (pathname, accept) => {
    const res = await call(pathname, '1', undefined, accept)
    expect(res.status).toBe(503)
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8')
    expect((await res.json()).error).toBe('unavailable_on_cloudflare')
  })

  it('lets a core API through even with the paywall unconfigured', async () => {
    expect((await call('/api/mcp', '1')).headers.get('x-middleware-next')).toBe('1')
  })

  it('lets the mobile host reach /m now that the mobile page is restored', async () => {
    expect((await call('/office', '1', 'm.handsel.example')).headers.get('x-middleware-rewrite')).toMatch(/\/m$/)
    const rewritten = await call('/', '1', 'm.handsel.example')
    expect(rewritten.headers.get('x-middleware-rewrite')).toMatch(/\/m$/)
  })

  it('without the flag keeps the previous behavior', async () => {
    expect((await call('/office', undefined)).headers.get('x-middleware-next')).toBe('1')
    expect((await call('/explore', undefined, undefined, SAFARI)).headers.get('x-middleware-next')).toBe('1')
    expect((await call('/', undefined, 'm.handsel.example')).headers.get('x-middleware-rewrite')).toMatch(/\/m$/)
    expect(await (await call('/api/market/index', undefined)).json()).toEqual({ error: 'x402_paywall_unconfigured' })
  })
})

describe('the catch-all matcher', () => {
  const require = createRequire(import.meta.url)

  async function compiled() {
    const { config } = await import('@/middleware')
    const { getMiddlewareMatchers } = require('next/dist/build/analysis/get-page-static-info')
    return getMiddlewareMatchers(config.matcher, {}) as { regexp: string }[]
  }

  it('never runs under Next itself, with or without a host header', async () => {
    const { getMiddlewareRouteMatcher } = require('next/dist/shared/lib/router/utils/middleware-route-matcher')
    const matches = getMiddlewareRouteMatcher(await compiled())
    for (const headers of [{ host: 'handsel.example' }, {}]) {
      for (const p of ['/solana', '/api/mcp', '/api/admin/health']) expect(matches(p, { headers }, {})).toBe(false)
      for (const p of ['/', '/office', '/api/agents/a/report']) expect(matches(p, { headers }, {})).toBe(true)
    }
  })

  it('runs on every path under the installed OpenNext', async () => {
    // OpenNext's ESM only resolves inside its own bundler, so take the one
    // self-contained function from the copy @opennextjs/cloudflare links to.
    const cloudflare = realpathSync('node_modules/@opennextjs/cloudflare')
    const src = readFileSync(path.join(cloudflare, '../aws/dist/core/routing/util.js'), 'utf8')
    const fn = src.match(/export (function getMiddlewareMatch\([\s\S]*?\n\})/)
    expect(fn).not.toBeNull()
    const getMiddlewareMatch = new Function(`return (${fn![1]})`)()
    const regexes = getMiddlewareMatch({ middleware: { '/': { matchers: await compiled() } } }) as RegExp[]
    for (const p of ['/', '/solana', '/m', '/api/admin/health']) expect(regexes.some((r) => r.test(p))).toBe(true)
  })
})

describe('next.config.mjs', () => {
  it('inlines the flag only on the Cloudflare build', async () => {
    const load = async (flag: string | undefined) => {
      vi.stubEnv('HANDSEL_CF_BUILD', flag)
      vi.resetModules()
      return (await import('../next.config.mjs')).default as { env?: Record<string, string> }
    }
    expect((await load('1')).env).toEqual({ HANDSEL_CF_CORE: '1' })
    expect('env' in (await load(undefined))).toBe(false)
  })
})
