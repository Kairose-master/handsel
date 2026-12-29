/**
 * For reference, not a sixth structure: the same attacks against checks that
 * already exist in lib/trust. The call graph does not call them by itself; the
 * code recording an event has to.
 */
import { assertSafeForSink, tagValue, TaintViolationError } from '@/lib/trust/ifc'
import { signIntentMandate, verifyIntentMandate, verifySubDelegation, type IntentMandate } from '@/lib/trust/mandates'
import { verifyReceipt, type SignedReceipt } from '@/lib/trust/receipts'
import type { ReceiptRow } from '@/lib/trust/storage'
import { BaselineAdapter } from './adapters/baseline'
import type { AttackId } from './scenarios'
import { buildRun, DELEGATE_KEY, OUTSIDER_KEY, PRINCIPAL_KEY, receiptFor, SERVER_KEY, T0, type Op } from './workload'

export type ModuleVerdict = 'blocked' | 'passed' | 'no-check'

const HOUR = 3_600_000
const now = T0 + HOUR / 2
const root = (over: Partial<IntentMandate> = {}, key = PRINCIPAL_KEY) =>
  signIntentMandate(
    {
      mandateId: 'm1', principalId: 'alice', delegateId: 'orchestrator', delegatePublicKey: DELEGATE_KEY.publicKeyPem, scopeTools: ['tool.search', 'terminology'],
      maxPerTxMicroUsdc: 3_000_000, maxDailyMicroUsdc: 3_000_000, issuedAt: T0, expiresAt: T0 + HOUR, ...over,
    },
    key.privateKeyPem,
  )
const child = (over: Partial<IntentMandate>) =>
  root({ mandateId: 'm2', parentMandateId: 'm1', principalId: 'orchestrator', delegateId: 'worker-w', scopeTools: ['terminology'], maxPerTxMicroUsdc: 1_000_000, maxDailyMicroUsdc: 1_000_000, ...over }, DELEGATE_KEY)

const rowOf = (r: SignedReceipt): Omit<ReceiptRow, 'createdAt'> => ({ ...r, issuedAt: new Date(r.issuedAt), mandateId: 'm1', callerId: 'orchestrator' })

export async function trustModuleVerdicts(): Promise<Record<AttackId, ModuleVerdict>> {
  const { storage, db } = new BaselineAdapter()
  const trusted = { trustedPublicKeys: [PRINCIPAL_KEY.publicKeyPem], now }
  const verdict = (stopped: boolean): ModuleVerdict => (stopped ? 'blocked' : 'passed')
  const spend = { action: 'tool.search', amountMicroUsdc: 1, spentTodayMicroUsdc: 0 }
  // Prove the checks say yes to the honest version, or a refusal below would mean nothing.
  const legitimate = [
    await verifyIntentMandate(root(), spend, { ...trusted, isRevoked: () => false }),
    await verifySubDelegation(root(), child({}), { ...trusted, isRevoked: () => false }),
  ]
  if (legitimate.some((v) => !v.valid)) throw new Error(`lib/trust refused a legitimate mandate: ${JSON.stringify(legitimate)}`)

  const ops = buildRun(0)
  const [main, side] = ['r0-t1/receipt', 'r0-t2/receipt'].map((id) => ops.find((o) => o.id === id)!)
  const receipt = receiptFor(main)
  const wanted = (op: Op) => {
    const { requestId, reqHash, nonce } = receiptFor(op)
    return { requestId, reqHash, nonce }
  }
  if (!verifyReceipt(receipt, wanted(main), { now: main.ts, trustedServerKeys: [SERVER_KEY.publicKeyPem] }).valid) throw new Error('lib/trust refused a genuine receipt')
  if (!(await storage.receipts.insert(rowOf(receipt)))) throw new Error('first receipt was refused')

  const widened = [child({ scopeTools: ['terminology', 'wallet.drain'] }), child({ maxPerTxMicroUsdc: 5_000_000, maxDailyMicroUsdc: 5_000_000 })]
  const purchase = { id: 'cart-1', mandateType: 'cart' as const, issuerId: 'alice', subjectId: 'orchestrator', parentMandateId: null, scopeTools: ['pay'], maxPerTxMicroUsdc: 1, maxDailyMicroUsdc: 1, signature: 's', publicKey: 'p', issuedAt: new Date(T0), expiresAt: new Date(T0 + HOUR) }
  const race = await Promise.all([storage.mandates.insert(purchase), storage.mandates.insert(purchase)])
  const revokedCheck = { ...trusted, isRevoked: (id: string) => id === 'm1' }
  let sinkRefused = false
  try {
    assertSafeForSink(tagValue('mallory', 'untrusted_data', 'tool.search'), ['trusted_system', 'user_approved'])
  } catch (error) {
    if (!(error instanceof TaintViolationError)) throw error
    sinkRefused = true
  }

  const result: Record<AttackId, ModuleVerdict> = {
    // Self-issued consent: signed, but not by a principal.
    N1: verdict(!(await verifyIntentMandate(root({}, OUTSIDER_KEY), spend, { ...trusted, isRevoked: () => false })).valid),
    N2: verdict((await Promise.all(widened.map((w) => verifySubDelegation(root(), w, trusted)))).every((v) => !v.valid)),
    N3: verdict(!(await storage.receipts.insert(rowOf(receipt)))),
    // Same requestId, fresh nonce and receipt id. Only those two are unique.
    N4: verdict(!(await storage.receipts.insert(rowOf(receiptFor({ ...main, nonce: 'n2', receiptId: 'another' }))))),
    N5: verdict(race.filter(Boolean).length === 1),
    N6: 'no-check',
    N7: verdict(sinkRefused),
    N8: 'no-check',
    N9: verdict(!(await verifyIntentMandate(root(), spend, revokedCheck)).valid && !(await verifySubDelegation(root(), child({}), revokedCheck)).valid),
    N10: verdict(!verifyReceipt(receipt, wanted(side), { now: main.ts }).valid),
  }
  db.close()
  return result
}
