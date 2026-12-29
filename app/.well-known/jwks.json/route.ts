export const dynamic = 'force-dynamic'

/** GET /.well-known/jwks.json: public keys for this deployment's Agent Card signatures. */
export async function GET() {
  const [{ cardSigner }, { buildJwksDocument }] = await Promise.all([import('@/lib/pomi/config'), import('@/lib/pomi/vendor/inbound')])
  try {
    const signer = cardSigner()
    return Response.json(buildJwksDocument(signer ? [signer.publishedJwk] : []), {
      headers: { 'Cache-Control': 'public, max-age=300' },
    })
  } catch (error) {
    console.error('[pomi] JWKS unavailable:', error)
    return Response.json({ error: 'misconfigured' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
}
