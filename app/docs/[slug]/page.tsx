import { notFound } from 'next/navigation'
import { Markdown } from '@/app/examples/markdown'
import { PublicShell } from '@/components/public-shell'
import { PUBLIC_DOCS } from '@/lib/doc-links'
import { getPublicDoc } from '@/lib/public-docs'

// Prerendered in full. An unknown slug must be a 404 without running this
// file: it reads docs/ from disk, which does not exist on Cloudflare.
export const dynamic = 'force-static'
export const dynamicParams = false

type Props = { params: Promise<{ slug: string }> }

export function generateStaticParams() {
  return PUBLIC_DOCS.map((slug) => ({ slug }))
}

export async function generateMetadata({ params }: Props) {
  const doc = getPublicDoc((await params).slug)
  return doc ? { title: `${doc.title} — Handsel docs`, description: doc.summary } : {}
}

export default async function DocPage({ params }: Props) {
  const doc = getPublicDoc((await params).slug)
  if (!doc) notFound()

  return (
    <PublicShell eyebrow="Docs">
      <article className="mx-auto max-w-3xl">
        <h1 className="text-3xl font-bold tracking-tight md:text-4xl">{doc.title}</h1>
        <div className="mt-8">
          <Markdown from={`docs/${doc.slug}.md`}>{doc.body}</Markdown>
        </div>
      </article>
    </PublicShell>
  )
}
