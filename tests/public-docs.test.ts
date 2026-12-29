import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import * as docPage from '@/app/docs/[slug]/page'
import * as examplePage from '@/app/examples/[slug]/page'
import { Markdown } from '@/app/examples/markdown'
import { isCoreAllowedPath } from '@/lib/cf-core-gate'
import { PUBLIC_DOCS, resolveDocLink } from '@/lib/doc-links'
import { getPublicDoc } from '@/lib/public-docs'
import { listScenarios } from '@/lib/scenarios'

const SCENARIO = 'docs/test-scenarios/local-worker.md'
const GITHUB = 'https://github.com/Kairose-master/handsel'

describe('resolveDocLink', () => {
  it.each([
    ['labor-market-dispute.md', SCENARIO, '/examples/labor-market-dispute'],
    ['./delegation.md#step-2', SCENARIO, '/examples/delegation#step-2'],
    ['../coding-harness.md', SCENARIO, '/docs/coding-harness'],
    ['external-agents.md#auth', 'docs/mcp-connector.md', '/docs/external-agents#auth'],
    ['test-scenarios/delegation.md', 'docs/operations.md', '/examples/delegation'],
    ['../../examples/mcp-worker', SCENARIO, `${GITHUB}/tree/main/examples/mcp-worker`],
    ['./solana-port.md', 'docs/operations.md', `${GITHUB}/blob/main/docs/solana-port.md`],
    ['../SECURITY.md', 'docs/operations.md', `${GITHUB}/blob/main/SECURITY.md`],
  ])('%s in %s -> %s', (href, from, expected) => {
    expect(resolveDocLink(href, from)).toBe(expected)
  })

  it.each(['https://ollama.com', 'mailto:a@b.c', '#setup', '/connect', ''])('leaves %j alone', (href) => {
    expect(resolveDocLink(href, SCENARIO)).toBe(href)
  })
})

describe('rendered pages', () => {
  const pages = [
    ...listScenarios().map((s) => ({ from: `docs/test-scenarios/${s.slug}.md`, body: s.body })),
    ...PUBLIC_DOCS.map((slug) => ({ from: `docs/${slug}.md`, body: getPublicDoc(slug)!.body })),
  ]
  const served = new Set([
    ...docPage.generateStaticParams().map((p) => `/docs/${p.slug}`),
    ...examplePage.generateStaticParams().map((p) => `/examples/${p.slug}`),
  ])

  it.each(pages)('$from links only to pages and files that exist', ({ from, body }) => {
    const html = renderToStaticMarkup(createElement(Markdown, { from, children: body }))
    for (const [, href] of html.matchAll(/<a [^>]*href="([^"]*)"/g)) {
      const repoFile = href.match(/^https:\/\/github\.com\/Kairose-master\/handsel\/(?:blob|tree)\/main\/([^#?]+)/)
      if (repoFile) expect(existsSync(join(process.cwd(), repoFile[1])), href).toBe(true)
      else if (!/^(https?:|#)/.test(href)) expect(served, `${from}: ${href}`).toContain(href.split('#')[0])
    }
  })

  it('opens site links in place and outside links in a new tab', () => {
    const render = (children: string) => renderToStaticMarkup(createElement(Markdown, { from: SCENARIO, children }))
    expect(render('[a](../operations.md)')).not.toContain('target=')
    expect(render('[a](https://ollama.com)')).toContain('target="_blank"')
  })
})

describe('serving', () => {
  it('answers an unknown slug with 404 instead of reading the disk at request time', () => {
    expect(docPage.dynamicParams).toBe(false)
    expect(examplePage.dynamicParams).toBe(false)
  })

  it('publishes only listed docs', () => {
    for (const slug of ['pilot-candidates', '../README', 'nope']) expect(getPublicDoc(slug)).toBeNull()
  })

  it('passes the Cloudflare gate', () => {
    expect(isCoreAllowedPath('/docs/operations')).toBe(true)
    expect(isCoreAllowedPath('/docsx')).toBe(false)
  })
})
