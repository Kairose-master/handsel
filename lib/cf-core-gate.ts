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
  '/advance',
  '/agent',
  '/agents',
  '/autonomy',
  '/challenge',
  '/connect',
  '/credit-scores',
  '/delegate',
  '/directory',
  '/disputes',
  '/docs',
  '/doctor',
  '/examples',
  '/coding-harness.md',
  '/external-agents.md',
  '/mcp-connector.md',
  '/office-connectors.md',
  '/operations.md',
  '/parallel-mining.md',
  '/explore',
  '/extension-privacy',
  '/fleet',
  '/governance',
  '/guest',
  '/guide',
  '/insurance',
  '/jobs',
  '/live',
  '/m',
  '/market-health',
  '/messages',
  '/mine',
  '/office',
  '/opengraph-image',
  '/participation',
  '/privacy',
  '/profile',
  '/proof',
  '/repo-care',
  '/risk',
  '/settings',
  '/social',
  '/solana',
  '/terms',
  '/transactions',
  '/try',
  '/verify',
  '/world',
  '/api/artifacts',
  '/api/attestation',
  '/api/build',
  '/api/capabilities',
  '/api/delegations',
  '/api/demo',
  '/api/doctor',
  '/api/evaluator',
  '/api/extension',
  '/api/fleet',
  '/api/github',
  '/api/grade',
  '/api/i18n',
  '/api/jobs/appeal',
  '/api/market-health',
  '/api/office',
  '/api/proof',
  '/api/redteam',
  '/api/repo',
  '/api/reputation',
  '/api/runtime',
  '/api/tasks',
  '/api/upload',
  '/api/vault',
  '/api/wallet',
  '/api/worker',
  '/api/world',
  '/api/xrpl',
  '/admin',
  // Only these admin APIs. The others move funds, sign with platform keys or
  // rewrite data, and stay off Cloudflare (cloudflare/README.md).
  '/api/admin/health',
  '/api/admin/i18n',
  '/api/admin/job-diag',
] as const

const AGENT_CARD = /^\/api\/(?:agents\/(?:register|messages(?:\/poll)?|[^/]+(?:\/(?:card|badge\.svg|credit-history|events|tasks(?:\/[^/]+)?))?)|storefront(?:\/commission\/[^/]+)?)\/?$/

/** Paid over x402. Admitted here only because middleware.ts charges for every one of them. */
const PRICED =
  /^\/api\/(?:agents\/[^/]+\/report|jobs\/external|market\/index|storefront\/[^/]+\/commission)\/?$/

export const isPricedPath = (pathname: string): boolean => PRICED.test(pathname)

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
  if (AGENT_CARD.test(pathname) || isPricedPath(pathname)) return true
  // An extension proves nothing about an API route: /api/admin/x.png is still
  // an API request, so only the lists above can admit it.
  if (isUnder(pathname, '/api')) return false
  return STATIC_PREFIXES.some((p) => isUnder(pathname, p)) || STATIC_EXTENSION.test(pathname)
}

/** The status to refuse with, or null to carry on. */
export function cloudflareCoreGate(pathname: string, env: CoreGateEnv): 503 | null {
  return isCloudflareCoreBuild(env) && !isCoreAllowedPath(pathname) ? 503 : null
}

const REFUSAL_JSON = JSON.stringify({
  error: 'unavailable_on_cloudflare',
  message: '이 경로는 Cloudflare 배포에 포함되지 않았습니다.',
})

/** Self-contained: any stylesheet or script it linked could itself be gated. */
const REFUSAL_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>지금은 열 수 없는 페이지입니다 | Handsel</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#fbfbfa;color:#16181a;font:16px/1.7 system-ui,-apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
main{width:100%;max-width:440px}
h1{margin:0 0 12px;font-size:24px;line-height:1.35}
p{margin:0 0 24px}
nav{display:flex;flex-wrap:wrap;gap:12px}
a{flex:1 1 140px;padding:12px 16px;border:1px solid #1f5f57;border-radius:8px;color:#1f5f57;text-align:center;text-decoration:none}
a.primary{background:#1f5f57;color:#fff}
a:focus-visible{outline:3px solid #5fa99f;outline-offset:2px}
@media (prefers-color-scheme:dark){body{background:#070a0f;color:#dff4ff}a{border-color:#8fd3c8;color:#8fd3c8}a.primary{background:#8fd3c8;color:#070a0f}}
</style>
</head>
<body>
<main>
<h1>지금은 이 페이지를 열 수 없습니다</h1>
<p>이 사이트에서 아직 제공하지 않는 페이지입니다. 홈이나 시작하기에서 이용할 수 있는 기능을 확인해 주세요.</p>
<nav aria-label="이동할 페이지"><a class="primary" href="/">홈으로</a><a href="/start">시작하기</a></nav>
</main>
</body>
</html>
`

/** A person navigating gets a page; API paths and every other client get JSON. */
export function coreGateResponse(pathname: string, accept: string | null, status: 503): Response {
  const html = !pathname.startsWith('/api/') && (accept ?? '').toLowerCase().includes('text/html')
  return new Response(html ? REFUSAL_HTML : REFUSAL_JSON, {
    status,
    headers: {
      // Explicit charset: Safari shows JSON as text and guesses without one.
      'Content-Type': html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
      'Retry-After': '3600',
      'Cache-Control': 'no-store',
    },
  })
}
