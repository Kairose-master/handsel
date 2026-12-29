import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createRouter } from '../cloudflare/router.mjs'
import { X402_RESOURCES } from '@/lib/x402-catalog'
import { isRouteFile } from '../scripts/cf-core-build.mjs'
import { buildRoutes, filesForGroup, groupOf, listAppFiles, loadRoutes, loadSplitManifest, relocateOutput, storePrerenderedPages } from '../scripts/cf-split-build.mjs'

const repo = path.resolve(__dirname, '..')
const files = listAppFiles(repo)
const routeFiles = files.filter(isRouteFile)
const routes = await loadRoutes(repo)

async function send(url: string, init?: RequestInit) {
  const binding = (name: string) => ({ fetch: vi.fn(async (_request: Request) => new Response(name)) })
  const env = { PAGES: binding('pages'), API: binding('api'), ASSETS: binding('assets') }
  const request = new Request(new URL(url, 'https://handsel.example'), init)
  const response = await createRouter(routes).fetch(request, env)
  return { env, request, response }
}
const target = async (url: string) => {
  const { response } = await send(url)
  return response.status === 503 ? 503 : response.text()
}

describe('route groups', () => {
  it('names only priced files that exist', () => {
    for (const rel of loadSplitManifest().excludePricedRoutes) expect(routeFiles).toContain(rel)
  })

  it('builds every served file in exactly the Worker the router sends it to', () => {
    const pages = filesForGroup('pages', files)
    const api = filesForGroup('api', files).filter((rel) => rel !== 'page.tsx')
    expect(pages.filter((rel) => api.includes(rel))).toEqual([])
    expect([...pages, ...api].sort()).toEqual(routeFiles.filter((rel) => groupOf(rel) !== null))
  })

  it('leaves out only admin, cron, webhook, mail and priced routes', () => {
    const priced = loadSplitManifest().excludePricedRoutes
    const others = routeFiles.filter((rel) => groupOf(rel) === null && !priced.includes(rel))
    expect(others.length).toBeGreaterThan(0)
    for (const rel of others) expect(rel).toMatch(/^(\(dashboard\)\/admin|api\/(admin|cron|webhooks|mail))\//)
  })

  it('ships no priced route, because the Cloudflare middleware skips the paywall', async () => {
    for (const { route } of X402_RESOURCES) expect(await target(route.split(' ')[1].replace('*', 'x')), route).toBe(503)
  })
})

describe('router', () => {
  it.each([
    '/', '/explore', '/try', '/connect', '/agents', '/mine', '/mine/', '/live', '/doctor', '/m', '/office',
    '/agent/a1', '/office/sessions/s1', '/api/mcp', '/api/me', '/api/auth/callback/github', '/api/agents/a1/card',
    '/.well-known/agent.json', '/.well-known/x402.json', '/.well-known/x402', '/.well-known/oauth-protected-resource/api/mcp',
    '/docs/operations', '/examples/delegation', '/opengraph-image', '/_next/static/chunks/gone.js', '/explore?a=/api/fleet',
  ])('sends %s to pages', async (url) => {
    expect(await target(url)).toBe('pages')
  })

  it.each([
    '/api/fleet', '/api/fleet/', '/api/agents/a1', '/api/agents/a1/badge.svg', '/api/agents/register',
    '/api/mandates', '/api/mandates/m1', '/api/callgraph/t1', '/api/receipts/r1', '/api/receipts/verify',
    '/api/agents/a1/tasks/t1', '/api/storefront/commission/tok', '/api/worker/poll',
  ])('sends %s to api', async (url) => {
    expect(await target(url)).toBe('api')
  })

  it.each([
    '/admin/access', '/api/admin/health', '/api/cron/settle', '/api/webhooks/instagram', '/api/mail/inbound',
    '/api', '/api/nope', '/api/nope.png', '/nope', '/agent/a/b', '/explored',
  ])('refuses %s', async (url) => {
    expect(await target(url)).toBe(503)
  })

  it('leaves a missing file to the assets binding', async () => {
    expect(await target('/favicon.ico')).toBe('assets')
  })

  it('forwards the original request object', async () => {
    const { env, request } = await send('https://m.handsel.example/api/fleet', { method: 'POST', body: 'x' })
    expect(env.API.fetch).toHaveBeenCalledWith(request)
  })

  it('answers a refused API call in JSON even to a browser', async () => {
    const { response } = await send('/api/admin/health', { headers: { accept: 'text/html' } })
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({ error: 'unavailable_on_cloudflare' })
  })

  it('answers a refused browser page in Korean HTML with a home link', async () => {
    const { response } = await send('/admin/access', { headers: { accept: 'text/html,*/*' } })
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const html = await response.text()
    expect(html).toContain('lang="ko"')
    expect(html).toContain('<a href="/">')
  })
})

describe('buildRoutes', () => {
  it('orders static before dynamic before catch-all', () => {
    const built = buildRoutes(['api/x/[...all]/route.ts', 'api/x/[id]/route.ts', 'api/x/new/route.ts'], [])
    expect(built.map((route) => route.path)).toEqual(['/api/x/new', '/api/x/[id]', '/api/x/[...all]'])
  })

  it('refuses a rewrite it cannot translate', () => {
    expect(() => buildRoutes(['page.tsx'], [{ source: '/a/:id/b', destination: '/' }])).toThrow('Unsupported')
  })
})

it('moves a build together with the absolute imports inside it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-split-'))
  try {
    const [from, to] = [path.join(root, '.open-next'), path.join(root, 'dist/api')]
    const handler = 'server-functions/default/handler.mjs'
    fs.mkdirSync(path.join(from, path.dirname(handler)), { recursive: true })
    fs.writeFileSync(path.join(from, handler), `import("${from}/a.wasm")`)
    relocateOutput(from, to)
    expect(fs.existsSync(from)).toBe(false)
    expect(fs.readFileSync(path.join(to, handler), 'utf8')).toBe(`import("${to}/a.wasm")`)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it('stores prerendered pages except those that must revalidate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-split-'))
  try {
    for (const file of ['id/index.cache', 'id/examples/a.cache', 'id/directory.cache', '__fetch/id/x']) {
      fs.mkdirSync(path.dirname(path.join(root, 'cache', file)), { recursive: true })
      fs.writeFileSync(path.join(root, 'cache', file), '{}')
    }
    storePrerenderedPages(root, {
      routes: {
        '/': { initialRevalidateSeconds: false },
        '/examples/a': { initialRevalidateSeconds: false },
        '/directory': { initialRevalidateSeconds: 600 },
      },
    })
    const stored = fs.readdirSync(path.join(root, 'assets/cdn-cgi/_next_cache'), { recursive: true }).map(String)
    expect(stored.filter((name) => name.endsWith('.cache')).sort()).toEqual(['id/examples/a.cache', 'id/index.cache'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('Worker names', () => {
  const config = (name: string) => {
    const text = fs.readFileSync(path.join(repo, `cloudflare/wrangler.${name}.jsonc`), 'utf8')
    return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''))
  }
  it('bind preview to preview and production to production', () => {
    const [pages, api, router] = ['pages', 'api', 'router'].map(config)
    const bound = (services: { service: string }[]) => services.map((s) => s.service)
    expect(bound(router.services)).toEqual([pages.name, api.name])
    expect(bound(router.env.production.services)).toEqual([pages.env.production.name, api.env.production.name])
    const names = [pages, api, router].flatMap((c) => [c.name, c.env.production.name])
    expect(new Set(names).size).toBe(6)
  })

  it('give the pages Worker its own Pomi store in both environments', () => {
    const [pages, api, router] = ['pages', 'api', 'router'].map(config)
    const binding = { name: 'POMI_STORE', class_name: 'PomiStoreDO' } // a script_name here would share one store
    for (const env of [pages, pages.env.production]) expect(env.durable_objects.bindings).toEqual([binding])
    expect(pages.migrations).toEqual([{ tag: expect.any(String), new_sqlite_classes: ['PomiStoreDO'] }])
    expect(pages.env.production.migrations).toBeUndefined() // inherited
    expect(fs.readFileSync(path.join(repo, 'cloudflare', pages.main), 'utf8')).toContain('export class PomiStoreDO')
    expect(router.durable_objects).toBeUndefined()
  })

  it('give the api Worker its own trust store in both environments', () => {
    const api = config('api')
    const binding = { name: 'TRUST_STORE', class_name: 'TrustStoreDO' } // a script_name here would share one store
    for (const env of [api, api.env.production]) expect(env.durable_objects.bindings).toEqual([binding])
    expect(api.migrations).toEqual([{ tag: expect.any(String), new_sqlite_classes: ['TrustStoreDO'] }])
    expect(api.env.production.migrations).toBeUndefined() // inherited
    expect(fs.readFileSync(path.join(repo, 'cloudflare', api.main), 'utf8')).toContain('export class TrustStoreDO')
  })
})
