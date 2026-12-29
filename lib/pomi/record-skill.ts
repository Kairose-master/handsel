/**
 * What an approved request can run without Postgres or a model key:
 * `record-request`. It signs a receipt over the messages the owner approved,
 * with the key that signs Handsel's other receipts. Nothing else happens: no
 * model, no tool, no payment, and none of the requested work.
 *
 * The receipt is stored in the thread together with the draft that carries it
 * (thread.ts), so it cannot be sent without having been recorded.
 */
import { absoluteUrl } from '@/lib/origin'
import { hashCanonical, publicKeyPemOf } from '@/lib/trust/envelope'
import { issueSignedReceipt, type SignedReceipt } from '@/lib/trust/receipts'
import { POPPY_ENDPOINT_PATH } from './config'
import type { Thread } from './thread'

export const RECORD_SKILL = {
  id: 'record-request',
  name: 'Signed request record',
  description:
    'Records a text request and answers with a signed receipt for it. It does not run an AI model, does not carry out the request and does not move money. The owner approves the request first, and the reply before it is sent.',
  tags: ['text', 'receipt'],
} as const

/** `HANDSEL_RECEIPT_SIGNING_KEY` (Ed25519, PKCS#8 PEM), or null when unset or unusable. */
export function receiptSigningKey(): string | null {
  const pem = process.env.HANDSEL_RECEIPT_SIGNING_KEY?.trim().replace(/\\n/g, '\n')
  if (!pem) return null
  try {
    publicKeyPemOf(pem)
    return pem
  } catch {
    // The cause can quote the key, so it is not logged.
    console.error('[pomi] HANDSEL_RECEIPT_SIGNING_KEY is not an Ed25519 PKCS#8 PEM; record-request is off')
    return null
  }
}

/** What `reqHash` covers. The sender can rebuild it from what it sent (docs/pomi-a2a.md). */
export const recordedRequest = (thread: Pick<Thread, 'id' | 'revision' | 'turns'>) => ({
  threadId: thread.id,
  revision: thread.revision,
  messages: thread.turns.filter((t) => t.role === 'user').map((t) => ({ id: t.requestId ?? '', text: t.text })),
})

/** `thread` is the one the owner approved, not a later version of it. */
export function runRecordSkill(thread: Thread, taskId: string, key: string, now: number): { output: string; receipt: SignedReceipt } {
  const request = recordedRequest(thread)
  const result = {
    skill: RECORD_SKILL.id,
    threadId: thread.id,
    revision: thread.revision,
    recordedAt: now,
    recorded: true,
    modelRun: false,
    requestCarriedOut: false,
    moneyMoved: false,
  }
  const receipt = issueSignedReceipt(
    {
      requestId: request.messages.at(-1)!.id,
      target: absoluteUrl(thread.channel === 'poppy' ? POPPY_ENDPOINT_PATH : `/api/a2a/agents/${encodeURIComponent(thread.slug)}`),
      action: RECORD_SKILL.id,
      reqHash: hashCanonical(request),
      nonce: `pomi:${taskId}`,
      status: 'completed',
      result,
      issuedAt: now,
    },
    key,
  )
  const reply = {
    status: 'recorded',
    note: 'Handsel recorded this request and signed a receipt for it. No AI model ran, the request was not carried out, and no money moved.',
    result,
    receipt,
  }
  // ASCII only. The receipt repeats the sender's message id, and stripping an
  // invisible character from it later would break the signature.
  const output = JSON.stringify(reply, null, 2).replace(/[^\n\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return { output, receipt }
}
