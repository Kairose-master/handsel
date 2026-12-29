import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  STASH_DIR,
  isRouteFile,
  listExcludedRoutes,
  loadManifest,
  restoreRoutes,
  runCoreBuild,
  shouldKeepRoute,
  stashRoutes,
} from '../scripts/cf-core-build.mjs'

const repo = path.resolve(__dirname, '..')
const manifest = loadManifest()

describe('core manifest', () => {
  it('names only pages and prefixes that exist', () => {
    for (const file of manifest.keepRouteFiles) expect(fs.existsSync(path.join(repo, 'app', file)), file).toBe(true)
    for (const prefix of manifest.keepRoutePrefixes) {
      expect(fs.existsSync(path.join(repo, 'app', prefix)), prefix).toBe(true)
    }
  })
})

describe('route selection', () => {
  it.each([
    ...manifest.keepRouteFiles,
    'api/a2a/route.ts',
    'api/a2a/agent-card/route.ts',
    'api/agents/[id]/card/route.ts',
    'api/auth/[...all]/route.ts',
    'api/mcp/route.js',
    '.well-known/x402/route.ts',
  ])('keeps %s', (rel) => {
    expect(shouldKeepRoute(rel, manifest)).toBe(true)
  })

  it.each([
    'guest/page.tsx',
    '(dashboard)/office/page.tsx',
    'start/nested/page.tsx',
    'api/mcp/page.tsx',
    'api/agents/[id]/route.ts',
    'api/media/route.ts',
    'api/authors/route.ts',
    'route.ts',
  ])('excludes %s', (rel) => {
    expect(shouldKeepRoute(rel, manifest)).toBe(false)
  })

  it('recognises only page and route files', () => {
    for (const rel of ['page.tsx', 'a/page.js', 'a/route.ts', 'a/route.js']) expect(isRouteFile(rel)).toBe(true)
    for (const rel of ['layout.tsx', 'a/loading.tsx', 'a/not-found.tsx', 'a/error.tsx', 'globals.css', 'a/my-page.tsx']) {
      expect(isRouteFile(rel)).toBe(false)
    }
  })
})

describe('stash and restore', () => {
  let root: string
  const files = {
    'page.tsx': 'home',
    'layout.tsx': 'layout',
    'guest/page.tsx': 'guest',
    'guest/loading.tsx': 'loading',
    'api/jobs/[id]/route.ts': 'jobs',
    'api/mcp/route.ts': 'mcp',
  }
  const excluded = ['api/jobs/[id]/route.ts', 'guest/page.tsx']
  const app = (rel: string) => path.join(root, 'app', rel)
  const stash = (rel = '') => path.join(root, STASH_DIR, rel)

  const expectRestored = () => {
    for (const [rel, content] of Object.entries(files)) expect(fs.readFileSync(app(rel), 'utf8')).toBe(content)
    expect(fs.existsSync(stash())).toBe(false)
  }
  const build = (code: string) => runCoreBuild({ root, manifest, command: process.execPath, args: ['-e', code] })

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-core-'))
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(app(rel)), { recursive: true })
      fs.writeFileSync(app(rel), content)
    }
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('moves only the excluded files, then puts them back', () => {
    expect(listExcludedRoutes(root, manifest)).toEqual(excluded)
    stashRoutes(root, excluded)
    for (const rel of excluded) {
      expect(fs.existsSync(app(rel))).toBe(false)
      expect(fs.existsSync(stash(rel))).toBe(true)
    }
    expect(fs.existsSync(app('guest/loading.tsx'))).toBe(true)
    expect(fs.existsSync(app('api/mcp/route.ts'))).toBe(true)
    expect(listExcludedRoutes(root, manifest)).toEqual(excluded)
    expect(restoreRoutes(root)).toBe(2)
    expectRestored()
  })

  it('never overwrites a changed file and keeps its stash copy', () => {
    stashRoutes(root, excluded)
    fs.writeFileSync(app('guest/page.tsx'), 'edited')
    expect(() => restoreRoutes(root)).toThrow('guest/page.tsx')
    expect(fs.readFileSync(app('guest/page.tsx'), 'utf8')).toBe('edited')
    expect(fs.readFileSync(stash('guest/page.tsx'), 'utf8')).toBe('guest')
  })

  it('refuses to restore under a build that is still running', () => {
    stashRoutes(root, excluded)
    fs.writeFileSync(stash('.owner-pid'), String(process.ppid))
    expect(() => restoreRoutes(root)).toThrow('in use')
    expect(fs.existsSync(stash('guest/page.tsx'))).toBe(true)
  })

  it('builds without the excluded files and with the Cloudflare environment', async () => {
    const check = `const fs = require('node:fs')
      const ok = !fs.existsSync('app/guest/page.tsx') && fs.existsSync('app/page.tsx') &&
        process.env.HANDSEL_CF_BUILD === '1' && process.env.pnpm_config_verify_deps_before_run === 'false'
      process.exit(ok ? 0 : 1)`
    expect(await build(check)).toBe(0)
    expectRestored()
  })

  it('returns the exit code of a failed build and restores', async () => {
    expect(await build('process.exit(7)')).toBe(7)
    expectRestored()
  })

  it('restores when the build command cannot start', async () => {
    await expect(runCoreBuild({ root, manifest, command: path.join(root, 'missing'), args: [] })).rejects.toThrow()
    expectRestored()
  })

  it('recovers a stash left by an earlier run before building', async () => {
    stashRoutes(root, excluded)
    expect(await build('')).toBe(0)
    expectRestored()
  })

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('restores on %s', async (signal, expected) => {
    const moduleUrl = pathToFileURL(path.join(repo, 'scripts/cf-core-build.mjs')).href
    const script = `import { loadManifest, runCoreBuild } from ${JSON.stringify(moduleUrl)}
      process.exitCode = await runCoreBuild({
        root: ${JSON.stringify(root)}, manifest: loadManifest(), command: process.execPath,
        args: ['-e', 'console.log("BUILD_STARTED"); setInterval(() => {}, 1000)'],
      })`
    const runner = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = new Promise<number | null>((resolve) => runner.on('exit', resolve))
    let output = ''
    await new Promise<void>((resolve) => {
      runner.stdout.on('data', (chunk) => {
        output += chunk
        if (output.includes('BUILD_STARTED')) resolve()
      })
    })
    expect(fs.existsSync(app('guest/page.tsx'))).toBe(false)
    runner.kill(signal)
    expect(await exited).toBe(expected)
    expectRestored()
  })
})
