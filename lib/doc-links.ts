/**
 * Where a relative link inside the repo's markdown points once that markdown
 * is a web page. The files link to each other as files (`../operations.md`),
 * which a browser resolves against the page URL and so to nothing.
 *
 * Pure and import-free, so the renderer and the tests share one answer.
 */

const REPO = 'https://github.com/Kairose-master/handsel'
const SCENARIO_DIR = 'docs/test-scenarios/'

/**
 * docs/<slug>.md files served at /docs/<slug>. An explicit list, not the
 * directory: docs/ also holds drafts and sales notes that nobody chose to
 * publish on the site. Links to anything else go to the public repository.
 */
export const PUBLIC_DOCS = [
  'coding-harness',
  'external-agents',
  'mcp-connector',
  'office-connectors',
  'operations',
  'parallel-mining',
] as const

/**
 * @param href the link as written
 * @param from repo-relative path of the file it is written in
 */
export function resolveDocLink(href: string, from: string): string {
  // Absolute URLs, mailto:, site paths and in-page anchors already work.
  if (!href || /^([a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return href
  const { pathname, search, hash } = new URL(href, `https://repo.invalid/${from}`)
  const file = pathname.slice(1)
  const suffix = `${search}${hash}`

  const scenario = file.startsWith(SCENARIO_DIR) && file.slice(SCENARIO_DIR.length).match(/^([^/]+)\.md$/)
  if (scenario) return `/examples/${scenario[1]}${suffix}`
  const doc = file.match(/^docs\/([^/]+)\.md$/)
  if (doc && (PUBLIC_DOCS as readonly string[]).includes(doc[1])) return `/docs/${doc[1]}${suffix}`

  const isFile = /\.[^/.]+$/.test(file)
  return `${REPO}/${isFile ? 'blob' : 'tree'}/main/${file}${suffix}`
}
