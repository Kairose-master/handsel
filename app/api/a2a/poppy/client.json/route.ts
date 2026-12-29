export const dynamic = 'force-dynamic'

/** GET: client metadata of Handsel's own Poppy test operator. 404 unless POPPY_TEST_OPERATOR_PRIVATE_JWK is set. */
export async function GET() {
  return (await import('@/lib/pomi/test-operator')).serveTestOperator('clientDocument')
}
