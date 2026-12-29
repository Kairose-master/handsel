/**
 * A Poppy operator that Handsel itself controls, for trying the merchant side
 * without Pomi. Publishing it grants nothing: requests are accepted only from
 * operators listed in POPPY_ALLOWED_OPERATORS, which stays empty by default.
 */
import { privateJwkFromEnv, publicHttpsOrigin } from './config'
import { exportPublicJwk, importPrivateEcJwk, importPublicEcJwk, jwkThumbprint, type Es256KeyPair, type PrivateEcJwk } from './vendor/jws'
import { createPoppyOperator, type PoppyOperator } from './vendor/poppy'

export const TEST_OPERATOR_KEY = 'POPPY_TEST_OPERATOR_PRIVATE_JWK'

export function keyPairOf(privateKey: Es256KeyPair['privateKey']): Es256KeyPair {
  const jwk = exportPublicJwk(privateKey)
  const kid = jwkThumbprint(jwk)
  return {
    privateKey,
    publicKey: importPublicEcJwk(jwk)!.key,
    jwk,
    kid,
    publishedJwk: { ...jwk, kid, alg: 'ES256', use: 'sig' },
    privateJwk: privateKey.export({ format: 'jwk' }) as unknown as PrivateEcJwk,
  }
}

/** The operator whose `client_id` is `<origin>/api/a2a/poppy/client.json`. */
export const operatorAt = (origin: string, privateJwk: PrivateEcJwk): PoppyOperator =>
  createPoppyOperator({ origin, clientName: 'Handsel test operator', keyPair: keyPairOf(importPrivateEcJwk(privateJwk)) })

/** Public documents only. Null unless the key is set and the origin is public HTTPS; throws on a malformed key. */
export function testOperatorDocuments(): Pick<PoppyOperator, 'clientDocument' | 'jwks'> | null {
  const privateKey = privateJwkFromEnv(TEST_OPERATOR_KEY)
  const site = publicHttpsOrigin()
  if (!privateKey || !site) return null
  const { clientDocument, jwks } = createPoppyOperator({
    origin: site.origin,
    clientName: 'Handsel test operator',
    keyPair: keyPairOf(privateKey),
  })
  return { clientDocument, jwks }
}

export async function serveTestOperator(document: 'clientDocument' | 'jwks'): Promise<Response> {
  try {
    const documents = testOperatorDocuments()
    return documents
      ? Response.json(documents[document], { headers: { 'Cache-Control': 'public, max-age=300' } })
      : Response.json({ error: 'not_configured' }, { status: 404, headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('[pomi] test operator unavailable:', error)
    return Response.json({ error: 'misconfigured' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
}
