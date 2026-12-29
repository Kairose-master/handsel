import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createRouter } from '../cloudflare/router.mjs'
import { X402_RESOURCES } from '@/lib/x402-catalog'
import { isRouteFile } from '../scripts/cf-core-build.mjs'
import { buildRoutes, filesForGroup, groupOf, listAppFiles, loadRoutes, loadSplitManifest, mergeAdminStatic, relocateOutput, storePrerenderedPages } from '../scripts/cf-split-build.mjs'

const repo = path.resolve(__dirname, '..')
const files = listAppFiles(repo)
const routeFiles = files.filter(isRouteFile)
const routes = await loadRoutes(repo)

async function send(url: string, init?: RequestInit) {
  const binding = (name: string) => ({ fetch: vi.fn(async (_request: Request) => new Response(name)) })
  const env = { PAGES: binding('pages'), API: binding('api'), ADMIN: binding('admin'), ASSETS: binding('assets') }
  const request = new Request(new URL(url, 'https://handsel.example'), init)
  const response = await createRouter(routes).fetch(request, env)
  return { env, request, response }
}
const target = async (url: string) => {
  const { response } = await send(url)
  return response.status === 503 ? 503 : response.text()
}

describe('route groups', () => {
  it('names only priced files and admin routes that exist', () => {
    const { pricedRoutes, adminPrefixes } = loadSplitManifest()
    for (const rel of pricedRoutes) expect(routeFiles).toContain(rel)
    for (const prefix of adminPrefixes) expect(routeFiles.some((rel) => rel.startsWith(`${prefix}/`)), prefix).toBe(true)
  })

  it('builds every served file in exactly the Worker the router sends it to', () => {
    const pages = filesForGroup('pages', files)
    const others = (['api', 'admin'] as const).flatMap((group) => filesForGroup(group, files).filter((rel) => rel !== 'page.tsx'))
    const built = [...pages, ...others]
    expect(new Set(built).size).toBe(built.length)
    expect(built.sort()).toEqual(routeFiles.filter((rel) => groupOf(rel) !== null))
  })

  it('leaves out only unlisted admin APIs, cron, webhook and mail', () => {
    const others = routeFiles.filter((rel) => groupOf(rel) === null)
    expect(others.length).toBeGreaterThan(0)
    for (const rel of others) expect(rel).toMatch(/^api\/(admin|cron|webhooks|mail)\//)
  })

  it('excludes an admin API nobody has listed', () => {
    expect(groupOf('api/admin/brand-new/route.ts')).toBeNull()
    expect(groupOf('api/admin/healthy/route.ts')).toBeNull()
  })

  it('sends every priced route to the admin Worker', async () => {
    for (const { route } of X402_RESOURCES) expect(await target(route.split(' ')[1].replace('*', 'x')), route).toBe('admin')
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
    '/admin/access', '/admin/credit-rules', '/admin/disputes', '/admin/pilots', '/admin/treasury', '/admin/access/',
    '/api/admin/health', '/api/admin/i18n', '/api/admin/job-diag', '/api/agents/a1/report', '/api/storefront/venture-lab/commission',
  ])('sends %s to admin', async (url) => {
    expect(await target(url)).toBe('admin')
  })

  it.each([
    '/admin', '/admin/nope', '/api/admin/migrate', '/api/admin/set-faucet-key', '/api/admin/resolve-stuck-job', '/api/cron/settle', '/api/webhooks/instagram', '/api/mail/inbound',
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
    const { response } = await send('/api/admin/minivault', { headers: { accept: 'text/html' } })
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({ error: 'unavailable_on_cloudflare' })
  })

  it('answers a refused browser page in Korean HTML with a home link', async () => {
    const { response } = await send('/admin/nope', { headers: { accept: 'text/html,*/*' } })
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

describe('mergeAdminStatic', () => {
  const STATIC = 'assets/_next/static/chunks'
  function dist(adminBody: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-split-'))
    const put = (file: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), body)
    }
    put(`pages/${STATIC}/shared.js`, 'same')
    put(`admin/${STATIC}/shared.js`, adminBody)
    put(`admin/${STATIC}/only-admin.js`, 'admin')
    return root
  }

  it('adds the admin scripts to the assets the router serves', () => {
    const root = dist('same')
    try {
      mergeAdminStatic(root)
      expect(fs.readFileSync(path.join(root, `pages/${STATIC}/only-admin.js`), 'utf8')).toBe('admin')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses two different files with one name', () => {
    const root = dist('different')
    try {
      expect(() => mergeAdminStatic(root)).toThrow('Different builds')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Worker names', () => {
  const config = (name: string) => {
    const text = fs.readFileSync(path.join(repo, `cloudflare/wrangler.${name}.jsonc`), 'utf8')
    return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''))
  }
  it('bind preview to preview and production to production', () => {
    const [pages, api, admin, router] = ['pages', 'api', 'admin', 'router'].map(config)
    const bound = (services: { service: string }[]) => services.map((s) => s.service)
    expect(bound(router.services)).toEqual([pages.name, api.name, admin.name])
    expect(bound(router.env.production.services)).toEqual([pages.env.production.name, api.env.production.name, admin.env.production.name])
    expect([admin.name, admin.env.production.name]).toEqual(['handsel-preview-admin', 'handsel-admin'])
    for (const inner of [pages, api, admin]) expect([inner.workers_dev, inner.preview_urls]).toEqual([false, false])
    const names = [pages, api, admin, router].flatMap((c) => [c.name, c.env.production.name])
    expect(new Set(names).size).toBe(8)
  })

  it('give the pages Worker its own Pomi store in both environments', () => {
    const [pages, api, router] = ['pages', 'api', 'router'].map(config)
    const binding = { name: 'POMI_STORE', class_name: 'PomiStoreDO' } // a script_name here would share one store
    for (const env of [pages, pages.env.production]) expect(env.durable_objects.bindings).toContainEqual(binding)
    expect(pages.migrations).toEqual([{ tag: expect.any(String), new_sqlite_classes: ['PomiStoreDO'] }])
    expect(pages.env.production.migrations).toBeUndefined() // inherited
    expect(fs.readFileSync(path.join(repo, 'cloudflare', pages.main), 'utf8')).toContain('export class PomiStoreDO')
    expect(router.durable_objects).toBeUndefined()
  })

  it("bind the pages Worker to the api Worker's trust store and to Workers AI, per environment", () => {
    const [pages, api] = ['pages', 'api'].map(config)
    for (const [env, owner] of [[pages, api.name], [pages.env.production, api.env.production.name]]) {
      const trust = env.durable_objects.bindings.filter((b: { name: string }) => b.name === 'TRUST_STORE')
      expect(trust).toEqual([{ name: 'TRUST_STORE', class_name: 'TrustStoreDO', script_name: owner }])
      expect(env.ai).toEqual({ binding: 'AI' })
    }
  })

  it('deploy api before pages, which binds to its class, and the router last', () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
    for (const name of ['cf:preview', 'cf:deploy']) {
      const order = [...scripts[name].matchAll(/wrangler\.(\w+)\.jsonc/g)].map((m) => m[1])
      expect(order, name).toEqual(['api', 'pages', 'admin', 'router'])
    }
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
