/**
 * The Cloudflare build ships only the core routes (the Worker has a 1s startup
 * CPU limit). Everything left out would answer a bare 404, which reads as "no
 * such thing"; this gate makes it an explicit 503 instead.
 *
 * Pure and import-free: middleware.ts loads it on every deployment.
 */

export type CoreGateEnv = { HANDSEL_CF_CORE?: string }

/** Each matches itself and anything below it, never a longer sibling name. */
const CORE_PREFIXES = [
  '/start',
  '/trust',
  '/dashboard',
  '/sign-in',
  '/sign-up',
  '/.well-known',
  '/api/a2a',
  '/api/mcp',
  '/api/receipts',
  '/api/mandates',
  '/api/callgraph',
  '/api/harness',
  '/api/x402',
  '/api/auth',
  '/api/me',
  '/api/signin',
  '/api/signout',
  '/api/signup',
  '/api/oauth',
  '/oauth/authorize',
] as const

const AGENT_CARD = /^\/api\/agents\/[^/]+\/card\/?$/

const STATIC_PREFIXES = ['/_next', '/favicon', '/robots.txt', '/sitemap.xml', '/icon', '/apple-icon'] as const
const STATIC_EXTENSION =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|m?js|map|json|txt|xml|md|sh|webmanifest|woff2?|ttf|otf|mp4|webm|mp3|wav|glb|gltf|wasm|pdf)$/i

const isUnder = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`)

export function isCloudflareCoreBuild(env: CoreGateEnv): boolean {
  return env.HANDSEL_CF_CORE === '1'
}

export function isCoreAllowedPath(pathname: string): boolean {
  if (pathname === '/') return true
  if (CORE_PREFIXES.some((p) => isUnder(pathname, p))) return true
  if (AGENT_CARD.test(pathname)) return true
  // An extension proves nothing about an API route: /api/admin/x.png is still
  // an API request, so only the lists above can admit it.
  if (isUnder(pathname, '/api')) return false
  return STATIC_PREFIXES.some((p) => isUnder(pathname, p)) || STATIC_EXTENSION.test(pathname)
}

/** The status to refuse with, or null to carry on. */
export function cloudflareCoreGate(pathname: string, env: CoreGateEnv): 503 | null {
  return isCloudflareCoreBuild(env) && !isCoreAllowedPath(pathname) ? 503 : null
}
