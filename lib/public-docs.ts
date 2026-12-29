import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PUBLIC_DOCS } from '@/lib/doc-links'
import { parseMarkdown } from '@/lib/scenarios'

/** A published doc, or null. Build time only: a Worker has no docs/ to read. */
export function getPublicDoc(slug: string) {
  if (!(PUBLIC_DOCS as readonly string[]).includes(slug)) return null
  return parseMarkdown(slug, readFileSync(join(process.cwd(), 'docs', `${slug}.md`), 'utf8'))
}
