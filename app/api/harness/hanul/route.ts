import {
  CATEGORY_TIER,
  CONSENT_MODES,
  DEFAULT_CONSENT_POLICY,
  HANUL_HARNESS_VERSION,
  HARD_DENIED_CATEGORIES,
  HARNESS_CATEGORIES,
  HARNESS_MAX_SKEW_MS,
  MANDATE_MAX_LIFETIME_MS,
  SIGNING_DOMAINS,
  evaluateHarnessConsent,
  harnessSigningKey,
  httpStatusFor,
  isHardDenied,
  publicKeyOf,
  readHarnessBody,
  strictest,
  verifyCartMandate,
  verifyRequestEnvelope,
} from '@/lib/harness/hanul-protocol'
import { A2A_METHODS, HANDSEL_RESOURCES, peerMessageToA2A, type A2ARequest } from '@/lib/harness/hanul-peer-bridge'
import { absoluteUrl, mcpUrl, origin } from '@/lib/origin'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const noStore = { 'Cache-Control': 'no-store' }

function acknowledgementKey() {
  try {
    const key = harnessSigningKey()
    return key ? { status: 'configured', publicKey: publicKeyOf(key) } : { status: 'not_configured', publicKey: null }
  } catch {
    return { status: 'misconfigured', publicKey: null }
  }
}

/** GET /api/harness/hanul — public discovery document. */
export async function GET() {
  return Response.json(
    {
      name: 'handsel-hanul-harness',
      version: HANUL_HARNESS_VERSION,
      stateless: true,
      audience: origin(),
      endpoints: {
        discovery: absoluteUrl('/api/harness/hanul'),
        preflight: absoluteUrl('/api/harness/hanul'),
        handshake: absoluteUrl('/api/harness/hanul/handshake'),
        agentCard: absoluteUrl('/.well-known/agent.json'),
        a2a: absoluteUrl('/api/a2a'),
        mcp: mcpUrl(),
      },
      a2a: { protocol: 'JSON-RPC 2.0', methods: Object.values(A2A_METHODS) },
      mcp: { resourceUris: HANDSEL_RESOURCES.map((r) => `handsel://${r}/{id}`) },
      consent: {
        modes: CONSENT_MODES,
        categories: HARNESS_CATEGORIES.map((category) => ({
          category,
          riskTier: CATEGORY_TIER[category],
          default: isHardDenied(category) ? 'deny' : DEFAULT_CONSENT_POLICY[category],
          withSignedMandate: DEFAULT_CONSENT_POLICY[category],
        })),
        hardDenied: {
          categories: HARD_DENIED_CATEGORIES,
          rule: 'Always deny without a verified CartMandate. With one, the most a policy can yield is ask.',
        },
      },
      signing: {
        algorithm: 'Ed25519',
        publicKeyEncoding: 'raw 32 bytes, base64url without padding',
        signatureEncoding: '64 bytes, base64url without padding',
        input: 'UTF-8 of: domain + "\\n" + canonical JSON of the object without "signature"',
        canonicalJson: 'object keys sorted recursively, no whitespace',
        domains: SIGNING_DOMAINS,
        maxClockSkewSeconds: HARNESS_MAX_SKEW_MS / 1000,
        maxMandateLifetimeSeconds: MANDATE_MAX_LIFETIME_MS / 1000,
      },
      handshake: {
        fields: ['version', 'clientId', 'publicKey', 'audience', 'nonce', 'issuedAt', 'signature'],
        proves: 'Possession of the private key. It does not verify clientId and creates no session.',
        acknowledgementKey: acknowledgementKey(),
      },
      externalPayloads: { trust: 'untrusted_data' },
    },
    { headers: noStore },
  )
}

/**
 * POST /api/harness/hanul — would this action be allowed? Advisory: nothing is
 * dispatched, and the endpoint that finally acts must do its own checks.
 */
export async function POST(request: Request) {
  const refuse = (code: string, reason: string, status: number) =>
    Response.json({ decision: 'deny', reason, error: { code, reason }, a2a: null }, { status, headers: noStore })

  const read = await readHarnessBody(request)
  if (!read.ok) return refuse(read.code, read.reason, httpStatusFor(read.code))
  const audience = origin()
  const verified = verifyRequestEnvelope(read.body, { audience })
  if (!verified.ok) return refuse(verified.code, verified.reason, httpStatusFor(verified.code))

  const { envelope, policy, keyId } = verified
  const { action, mandate, dispatch } = envelope.request

  // A mandate that was sent and is bad is refused outright, even where none
  // was needed: the client believes it holds an authority it does not.
  let userKeyId: string | null = null
  if (mandate !== undefined) {
    const checked = verifyCartMandate(mandate, { audience, agentPublicKey: envelope.publicKey, action })
    if (!checked.ok) return refuse(checked.code, checked.reason, httpStatusFor(checked.code))
    userKeyId = checked.userKeyId
  }

  let verdict = evaluateHarnessConsent(policy, action, userKeyId !== null)
  let a2a: A2ARequest | null = null
  if (dispatch !== undefined) {
    const mapped = peerMessageToA2A(dispatch)
    if (!mapped.ok) return refuse(mapped.code, mapped.reason, 400)
    a2a = mapped.request
    // Judge the message too, or `read_file` could carry a tasks/send past an
    // owner who denies sending.
    verdict = strictest(verdict, evaluateHarnessConsent(policy, { toolName: a2a.method }, false))
  }

  return Response.json(
    {
      ...verdict,
      keyId,
      mandate: userKeyId ? { verified: true, userKeyId } : null,
      a2a: verdict.decision === 'deny' ? null : a2a,
    },
    { headers: noStore },
  )
}
