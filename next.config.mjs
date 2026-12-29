/** @type {import('next').NextConfig} */
const nextConfig = {
  // Cloudflare Workers build only: inlined into middleware.ts, where it turns
  // on the core-route gate (lib/cf-core-gate.ts).
  ...(process.env.HANDSEL_CF_BUILD === '1' ? { env: { HANDSEL_CF_CORE: '1' } } : {}),
  // Split Workers remove routes that benchmarks import, so the Cloudflare
  // build typechecks with benchmarks excluded. The repository typecheck still checks them.
  ...(process.env.HANDSEL_CF_BUILD === '1' ? { typescript: { tsconfigPath: 'tsconfig.cf.json' } } : {}),
  images: {
    unoptimized: true,
  },
  // The /examples routes read docs/test-scenarios/*.md; make sure those files
  // ship in the serverless bundle even if a route ever renders dynamically.
  outputFileTracingIncludes: {
    // Cloudflare Workers: pg loads pg-cloudflare's workerd build (dist/index.js),
    // which Next's file tracing otherwise drops in favour of dist/empty.js.
    '/*': ['./node_modules/.pnpm/pg-cloudflare@*/node_modules/pg-cloudflare/dist/**', './node_modules/.pnpm/pg-cloudflare@*/node_modules/pg-cloudflare/esm/**'],
    '/examples': ['./docs/test-scenarios/**'],
    '/examples/[slug]': ['./docs/test-scenarios/**'],
    '/api/mcp': ['./docs/test-scenarios/**'],
    // Docs-translation jobs read their source files at post time (the server
    // action bundles under the admin page that invokes it).
    '/admin/access': ['./docs/*.md', './minecraft/README.md'],
  },
  async rewrites() {
    // OAuth discovery documents for MCP connectors (Claude/ChatGPT).
    // RFC 8414/9728 fix these paths at the origin root; the :path* suffix
    // covers clients that append the resource path to the well-known URL.
    return [
      { source: '/.well-known/oauth-authorization-server/:path*', destination: '/api/oauth/metadata' },
      { source: '/.well-known/oauth-authorization-server', destination: '/api/oauth/metadata' },
      { source: '/.well-known/oauth-protected-resource/:path*', destination: '/api/oauth/protected-resource' },
      { source: '/.well-known/oauth-protected-resource', destination: '/api/oauth/protected-resource' },
      // What this deployment sells over x402 (lib/x402-catalog.ts), readable
      // without triggering a 402 — for crawlers that look for a well-known.
      { source: '/.well-known/x402.json', destination: '/api/x402/catalog' },
      // A2A discovery: agent-card.json is the current path, agent.json the older one.
      { source: '/.well-known/agent.json', destination: '/api/a2a/agent-card' },
      { source: '/.well-known/agent-card.json', destination: '/api/a2a/agent-card' },
    ]
  },
}

nextConfig.turbopack = {
  ...(nextConfig.turbopack ?? {}),
  resolveAlias: {
    ...(nextConfig.turbopack?.resolveAlias ?? {}),
    // Cloudflare Workers build only: drop the 3.5 MB x402 browser paywall bundle.
    ...(process.env.HANDSEL_CF_BUILD === '1' ? { 'x402/paywall': './cloudflare/x402-paywall-stub.mjs' } : {}),
  },
}

export default nextConfig
