import { receiptPublicKey } from '@/lib/trust/receipts'

export const dynamic = 'force-dynamic'

/**
 * GET /.well-known/receipt-keys.json — the public key this deployment signs
 * receipts with, for checking one offline. Empty when it signs none.
 */
export async function GET() {
  try {
    const key = receiptPublicKey()
    return Response.json({ keys: key ? [key] : [] }, { headers: { 'Cache-Control': 'public, max-age=300' } })
  } catch (error) {
    console.error('[receipts] key unavailable:', error instanceof Error ? error.message : 'unknown')
    return Response.json({ error: 'misconfigured' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
}
