#!/usr/bin/env node
// Cloudflare-only build: ships the app as three OpenNext Workers
// behind a thin router (cloudflare/router.mjs), because one Worker holding
// everything exceeds the startup CPU limit (error 10021).
//
//   pages  every non-admin page + the core API routes, less the manifest's apiPrefixes
//   api    the remaining API routes (the root page only satisfies next build)
//   admin  admin pages, the manifest's admin APIs and the x402 priced routes
//
// Each group is built by cf-core-build.mjs's stash/build/restore runner and
// moved to cloudflare/.dist/<group>; routes.json is written last.
//
//   node scripts/cf-split-build.mjs              build every group
//   node scripts/cf-split-build.mjs admin        rebuild one group
//   node scripts/cf-split-build.mjs --dry-run    print the plan and gate gaps
//   node scripts/cf-core-build.mjs --restore     recover from a killed run

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { STASH_DIR, isRouteFile, loadManifest, restoreRoutes, runCoreBuild, shouldKeepRoute } from './cf-core-build.mjs'

const SCRIPT = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SCRIPT), '..')
const DIST = path.join(ROOT, 'cloudflare/.dist')

/** @typedef {'pages' | 'api' | 'admin'} Group */
/** @typedef {{ path: string, pattern: string, group: Group }} Route */
/** @typedef {{ apiPrefixes: string[], adminPrefixes: string[], pricedRoutes: string[], excludePrefixes: string[] }} SplitManifest */

/** @type {readonly Group[]} */
export const GROUPS = ['pages', 'api', 'admin']
const METADATA_ROUTE = /(^|\/)(opengraph-image|twitter-image|icon|apple-icon)\.(tsx|ts|jsx|js)$/

/** @returns {SplitManifest} */
export function loadSplitManifest() {
  return JSON.parse(fs.readFileSync(path.join(path.dirname(SCRIPT), 'cf-split-manifest.json'), 'utf8'))
}

/** Every file under app/, counting those a killed run left in the stash. @param {string} root */
export function listAppFiles(root) {
  const files = new Set()
  for (const dir of [path.join(root, 'app'), path.join(root, STASH_DIR)]) {
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      files.add(path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    }
  }
  return [...files].sort()
}

/**
 * The Worker that serves a route file, or null when none does.
 * @param {string} rel
 * @returns {Group | null}
 */
export function groupOf(rel, split = loadSplitManifest(), core = loadManifest()) {
  // Before the exclusions: adminPrefixes picks single APIs out of the excluded api/admin.
  if (split.pricedRoutes.includes(rel)) return 'admin'
  if (split.adminPrefixes.some((prefix) => rel.startsWith(`${prefix}/`))) return 'admin'
  if (split.excludePrefixes.some((prefix) => rel.startsWith(`${prefix}/`))) return null
  if (/(^|\/)page\.[^/]+$/.test(rel)) return 'pages'
  if (split.apiPrefixes.some((prefix) => rel.startsWith(`${prefix}/`))) return 'api'
  return shouldKeepRoute(rel, core) ? 'pages' : 'api'
}

/** The route files a group's build keeps. @param {Group} group @param {string[]} files */
export function filesForGroup(group, files) {
  return files.filter((rel) => isRouteFile(rel) && (groupOf(rel) === group || rel === 'page.tsx'))
}

/** @param {string} text */
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** URL path of an app/ file's directory: route groups are not part of it. @param {string} rel */
function segmentsOf(rel) {
  return rel.split('/').slice(0, -1).filter((segment) => !/^\(.*\)$/.test(segment))
}

/** @param {string[]} segments */
function patternOf(segments) {
  const body = segments.map((segment) => {
    if (/^\[\[\.\.\..+\]\]$/.test(segment)) return '(?:/.+)?'
    if (/^\[\.\.\..+\]$/.test(segment)) return '/.+'
    if (/^\[.+\]$/.test(segment)) return '/[^/]+'
    return `/${escape(segment)}`
  })
  return `^${body.join('') || '/'}$`
}

/** Sort key matching Next's precedence: static, then [x], then [...x]. @param {string} route */
const precedence = (route) =>
  route.split('/').map((s) => (s.startsWith('[[') ? '3' : s.startsWith('[...') ? '2' : s.startsWith('[') ? '1' : `0${s}`)).join('/')

/**
 * The router's table, most specific first. A path missing from it is in no Worker.
 * @param {string[]} files
 * @param {{ source: string, destination: string }[]} rewrites
 * @returns {Route[]}
 */
export function buildRoutes(files, rewrites) {
  /** @type {Route[]} */
  const routes = []
  for (const rel of files) {
    const metadata = rel.match(METADATA_ROUTE)
    const group = metadata ? 'pages' : isRouteFile(rel) ? groupOf(rel) : null
    if (!group) continue
    const segments = [...segmentsOf(rel), ...(metadata ? [metadata[2]] : [])]
    routes.push({ path: `/${segments.join('/')}`, pattern: patternOf(segments), group })
  }
  routes.sort((a, b) => (precedence(a.path) < precedence(b.path) ? -1 : 1))
  for (const { source, destination } of rewrites) {
    const target = routes.find((route) => new RegExp(route.pattern).test(destination))
    if (!target) continue
    const base = source.replace(/\/:path\*$/, '')
    if (/[:*(]/.test(base)) throw new Error(`Unsupported rewrite source: ${source}`)
    routes.push({ path: source, pattern: `^${escape(base)}${base === source ? '' : '(?:/.+)?'}$`, group: target.group })
  }
  return routes
}

export async function loadRoutes(root = ROOT) {
  const { default: nextConfig } = await import(pathToFileURL(path.join(root, 'next.config.mjs')).href)
  return buildRoutes(listAppFiles(root), await nextConfig.rewrites())
}

/** Routes in a Worker that lib/cf-core-gate.ts would still refuse there. @param {Route[]} routes */
async function gateGaps(routes) {
  const { isCoreAllowedPath } = await import(pathToFileURL(path.join(ROOT, 'lib/cf-core-gate.ts')).href)
  return routes.filter((route) => !isCoreAllowedPath(route.path.replace(/\[+[^\]]+\]+/g, 'x').replace(':path*', 'x')))
}

/**
 * Move a finished build. OpenNext writes absolute imports of its .wasm and font
 * files into the server handler, so those have to follow the move.
 * @param {string} from @param {string} to
 */
export function relocateOutput(from, to) {
  fs.rmSync(to, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.renameSync(from, to)
  const handler = path.join(to, 'server-functions/default/handler.mjs')
  fs.writeFileSync(handler, fs.readFileSync(handler, 'utf8').replaceAll(`${from}/`, `${to}/`))
}

/**
 * Put prerendered pages where open-next.config.ts's read-only cache looks for
 * them. A page with a revalidate period is left out, since it would stay at its
 * build-time content forever; it renders per request instead.
 * @param {string} output an .open-next directory
 * @param {{ routes: Record<string, { initialRevalidateSeconds: number | false }> }} prerendered
 */
export function storePrerenderedPages(output, prerendered) {
  const cache = path.join(output, 'cache')
  for (const buildId of fs.readdirSync(cache).filter((name) => name !== '__fetch')) {
    for (const [route, { initialRevalidateSeconds }] of Object.entries(prerendered.routes)) {
      if (initialRevalidateSeconds !== false) continue
      const file = path.join(buildId, `${route === '/' ? 'index' : route.slice(1)}.cache`)
      const from = path.join(cache, file)
      if (!fs.existsSync(from)) continue
      const to = path.join(output, 'assets/cdn-cgi/_next_cache', file)
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
    }
  }
}

/**
 * The router serves /_next/static from the pages build only, so the admin
 * pages' scripts and styles have to be in it too. Names carry a content hash or
 * a build id; a clash would hand one Worker's pages the other's code.
 * @param {string} dist
 */
export function mergeAdminStatic(dist) {
  const [from, to] = ['admin', 'pages'].map((group) => path.join(dist, group, 'assets/_next/static'))
  if (!fs.existsSync(from) || !fs.existsSync(to)) return
  for (const entry of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const source = path.join(entry.parentPath, entry.name)
    const target = path.join(to, path.relative(from, source))
    if (fs.existsSync(target)) {
      if (!fs.readFileSync(source).equals(fs.readFileSync(target))) throw new Error(`Different builds of ${target}`)
      continue
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(source, target)
  }
}

/** @param {Group} group @returns {Promise<number>} */
async function buildGroup(group) {
  restoreRoutes(ROOT)
  const keepRouteFiles = filesForGroup(group, listAppFiles(ROOT))
  console.log(`[cf-split] ${group}: ${keepRouteFiles.length} route files`)
  const code = await runCoreBuild({
    root: ROOT,
    manifest: { keepRouteFiles, keepRoutePrefixes: [] },
    command: path.join(ROOT, 'node_modules/.bin/opennextjs-cloudflare'),
    args: ['build'],
  })
  if (code !== 0) return code
  if (group !== 'api') {
    const prerendered = JSON.parse(fs.readFileSync(path.join(ROOT, '.next/prerender-manifest.json'), 'utf8'))
    storePrerenderedPages(path.join(ROOT, '.open-next'), prerendered)
  }
  relocateOutput(path.join(ROOT, '.open-next'), path.join(DIST, group))
  return 0
}

/** @param {string[]} argv @returns {Promise<number>} */
async function main(argv) {
  const [option, ...rest] = argv
  const groups = option ? GROUPS.filter((group) => group === option) : GROUPS
  if (rest.length > 0 || (option !== '--dry-run' && groups.length === 0)) {
    console.error('Usage: node scripts/cf-split-build.mjs [pages | api | admin | --dry-run]')
    return 2
  }
  if (option === '--dry-run') {
    const files = listAppFiles(ROOT).filter(isRouteFile)
    for (const group of GROUPS) {
      const own = files.filter((rel) => groupOf(rel) === group)
      console.log(`\n# ${group} (${own.length})\n${own.join('\n')}`)
    }
    const excluded = files.filter((rel) => groupOf(rel) === null)
    console.log(`\n# in no Worker (${excluded.length})\n${excluded.join('\n')}`)
  } else {
    // A failed build must not leave an older table beside newer Workers.
    fs.rmSync(path.join(DIST, 'routes.json'), { force: true })
    for (const group of groups) {
      const code = await buildGroup(group)
      if (code !== 0) return code
    }
    mergeAdminStatic(DIST)
  }
  const routes = await loadRoutes()
  if (option !== '--dry-run') fs.writeFileSync(path.join(DIST, 'routes.json'), `${JSON.stringify(routes, null, 2)}\n`)
  const gaps = await gateGaps(routes)
  if (gaps.length > 0) {
    console.warn(`\n[cf-split] WARNING: lib/cf-core-gate.ts still answers 503 for ${gaps.length} shipped routes:`)
    for (const route of gaps) console.warn(`  ${route.path} (${route.group})`)
  }
  return 0
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT)) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(`[cf-split] ${error instanceof Error ? error.message : error}`)
    process.exitCode = 1
  }
}
