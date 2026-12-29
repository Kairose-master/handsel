import {
  createHandshakeAcknowledgement,
  harnessSigningKey,
  httpStatusFor,
  readHarnessBody,
  verifyHandshakeProof,
} from '@/lib/harness/hanul-protocol'
import { origin } from '@/lib/origin'

export const runtime = 'nodejs'

const noStore = { 'Cache-Control': 'no-store' }

/**
 * POST /api/harness/hanul/handshake — prove possession of an Ed25519 key.
 *
 * Creates no session and grants nothing, so replaying a proof inside its
 * 300-second window only earns another acknowledgement of the same key.
 */
export async function POST(request: Request) {
  const read = await readHarnessBody(request)
  const result = read.ok ? verifyHandshakeProof(read.body, { audience: origin() }) : read
  if (!result.ok) {
    const { code, reason } = result
    return Response.json({ status: 'rejected', error: { code, reason } }, { status: httpStatusFor(code), headers: noStore })
  }
  try {
    return Response.json(createHandshakeAcknowledgement(result, harnessSigningKey()), { headers: noStore })
  } catch (error) {
    console.error('[harness/hanul] signing key unusable:', error)
    return Response.json(
      { status: 'rejected', error: { code: 'server_misconfigured', reason: 'The acknowledgement could not be signed.' } },
      { status: 500, headers: noStore },
    )
  }
}
