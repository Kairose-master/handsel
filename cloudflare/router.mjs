// Picks the OpenNext Worker that holds a path and hands the request over
// untouched, so host, cookies and client IP reach the app as they arrived.
// Files in the assets directory are served before this code runs.

/** @typedef {{ fetch(request: Request): Promise<Response> }} Service */
/** @typedef {{ PAGES: Service, API: Service, ADMIN: Service, ASSETS: Service }} RouterEnv */

const UNAVAILABLE_HEADERS = { 'Retry-After': '3600', 'Cache-Control': 'no-store' }
const MESSAGE = '이 경로는 Cloudflare 배포에 포함되지 않았습니다.'

const PAGE = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>사용할 수 없는 페이지 | Handsel</title>
<style>
:root { color-scheme: light dark }
body { font: 16px/1.6 system-ui, sans-serif; max-width: 32rem; margin: 20vh auto 0; padding: 0 1.5rem }
h1 { font-size: 1.5rem }
</style>
</head>
<body>
<h1>지금은 이 페이지를 사용할 수 없습니다</h1>
<p>${MESSAGE}</p>
<p><a href="/">홈으로 돌아가기</a></p>
</body>
</html>
`

/** @param {Request} request @param {boolean} isApi */
function unavailable(request, isApi) {
  const headers = { ...UNAVAILABLE_HEADERS, Vary: 'Accept' }
  if (!isApi && request.headers.get('accept')?.includes('text/html')) {
    return new Response(PAGE, { status: 503, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } })
  }
  return new Response(JSON.stringify({ error: 'unavailable_on_cloudflare', message: MESSAGE }), {
    status: 503,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/** @param {{ pattern: string, group: string }[]} routes most specific first */
export function createRouter(routes) {
  const table = routes.map(({ pattern, group }) => ({ pattern: new RegExp(pattern), group }))

  /** @param {string} group @param {RouterEnv} env */
  const serviceFor = (group, env) => (group === 'admin' ? env.ADMIN : group === 'api' ? env.API : env.PAGES)

  return {
    /** @param {Request} request @param {RouterEnv} env @returns {Promise<Response>} */
    async fetch(request, env) {
      const { pathname } = new URL(request.url)
      // Next redirects a trailing slash itself; it only has to reach the right Worker.
      const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname
      const route = table.find(({ pattern }) => pattern.test(path))
      if (route) return serviceFor(route.group, env).fetch(request)
      if (path.startsWith('/_next/')) return env.PAGES.fetch(request)
      const isApi = path === '/api' || path.startsWith('/api/')
      // A missing file is an ordinary 404, not a withheld route.
      if (!isApi && /\.[a-z0-9]+$/i.test(path)) return env.ASSETS.fetch(request)
      return unavailable(request, isApi)
    },
  }
}
