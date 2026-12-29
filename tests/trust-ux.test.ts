import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import StartPage from '@/app/start/page'
import TrustPage from '@/app/trust/page'
import {
  TRUST_ERROR_CODES,
  classifyTrustError,
  correlateReceipt,
  evaluatorIndependence,
  formatUsdc,
  interpretVerifyResponse,
  mapEscrowTimeline,
  parseUsdc,
  prevalidateReceipt,
  summarizeMandate,
  trustError,
  type EscrowSnapshot,
  type EscrowStatus,
} from '@/lib/trust/ux-models'

const NOW = Date.parse('2026-12-29T00:00:00Z')
const KOREAN = /[가-힣]/
const PARTIES = { requester: 'req', solver: 'sol', evaluator: 'eval' }

describe('escrow timeline', () => {
  it.each(['graded', 'challenge', 'settled'] as EscrowStatus[])('never shows a payout for passed: null at %s', (status) => {
    for (const passed of [null, undefined]) {
      const view = mapEscrowTimeline({ ...PARTIES, status, passed })
      expect(view.outcome).toBe('indeterminate')
      expect(view.paid).toBe(false)
      expect(view.error?.failClosed).toBe(true)
      expect(view.headline).not.toContain('지급 완료')
      expect(view.stages.find((s) => s.id === 'graded')?.state).toBe('blocked')
      expect(view.stages.find((s) => s.id === 'settled')?.state).toBe('upcoming')
    }
  })

  it('says 지급 완료 only for a settled pass with three distinct parties', () => {
    const statuses: EscrowStatus[] = ['posted', 'accepted', 'submitted', 'graded', 'challenge', 'disputed', 'settled', 'refunded', 'expired']
    const paid = statuses.flatMap((status) =>
      [true, false, null].flatMap((passed) =>
        [PARTIES, { ...PARTIES, evaluator: 'sol' }, { ...PARTIES, evaluator: null }]
          .filter((parties) => {
            const view = mapEscrowTimeline({ ...parties, status, passed })
            expect(view.paid).toBe(view.headline === '지급 완료')
            return view.paid
          })
          .map((parties) => ({ status, passed, parties })),
      ),
    )
    expect(paid).toEqual([{ status: 'settled', passed: true, parties: PARTIES }])
  })

  it('requires all three parties to be pairwise distinct', () => {
    expect(evaluatorIndependence(PARTIES)).toBe('verified')
    expect(evaluatorIndependence({ ...PARTIES, evaluator: 'sol' })).toBe('violated')
    expect(evaluatorIndependence({ ...PARTIES, evaluator: 'req' })).toBe('violated')
    expect(evaluatorIndependence({ ...PARTIES, solver: 'req' })).toBe('violated')
    expect(evaluatorIndependence({ requester: 'r', solver: '0xAB', evaluator: '0xab' })).toBe('violated')
    expect(evaluatorIndependence({ ...PARTIES, evaluator: ' ' })).toBe('unknown')
  })

  it('does not call a refund or a lapsed deadline a settlement', () => {
    expect(mapEscrowTimeline({ ...PARTIES, status: 'refunded' }).stages.at(-1)?.label).toBe('환불 완료')
    expect(mapEscrowTimeline({ ...PARTIES, status: 'expired', passed: null }).stages.at(-1)?.label).toBe('기한 만료로 종료')
  })

  it('blocks on a status it does not know', () => {
    for (const status of ['released', 'constructor']) {
      expect(mapEscrowTimeline({ ...PARTIES, status, passed: true } as unknown as EscrowSnapshot).outcome).toBe('blocked')
    }
  })
})

describe('fail-closed errors', () => {
  it.each(TRUST_ERROR_CODES)('%s has Korean copy and a recovery action', (code) => {
    const view = trustError(code)
    for (const text of [view.title, view.description, view.recovery]) expect(text).toMatch(KOREAN)
    expect(view.failClosed).toBe(true)
    expect(classifyTrustError(code).code).toBe(code)
  })

  it.each([
    ['MISSING_SIGNATURE', 'missing_signature'],
    ['missing_signature_header', 'missing_signature'],
    ['invalid signature', 'invalid_signature'],
    ['nonce_already_used', 'replay_nonce'],
    ['ReplayNonce', 'replay_nonce'],
    ['timestamp out of range', 'clock_skew'],
    ['daily_limit_exceeded', 'overspend'],
    ['exceeds per-transaction cap', 'overspend'],
    ['evaluator_is_solver', 'self_evaluation'],
    ['selfEvaluation', 'self_evaluation'],
  ])('reads %s as %s', (raw, code) => {
    expect(classifyTrustError(raw).code).toBe(code)
    expect(classifyTrustError({ error: raw }).code).toBe(code)
    expect(classifyTrustError({ error: { code: raw } }).code).toBe(code)
  })

  it('reads browser network errors, and never throws on junk', () => {
    expect(classifyTrustError(new TypeError('Failed to fetch')).code).toBe('network_offline')
    for (const junk of [null, undefined, 42, [], {}, '', 'constructor', '__proto__', { error: null }]) {
      expect(classifyTrustError(junk)).toMatchObject({ code: 'unknown', failClosed: true })
    }
  })
})

describe('mandate summary', () => {
  const valid = { perTransactionUsdc: '5.5', dailyUsdc: '1234.000001', maxToolTier: 2, expiresAt: '2026-12-30T00:00:00Z' }

  it('formats limits exactly, with the expiry in Korean time', () => {
    const summary = summarizeMandate(valid, NOW)
    expect(summary).toMatchObject({ ok: true, status: 'active', perTransaction: '5.5 USDC', daily: '1,234.000001 USDC', tools: 'Tier 0~2 (외부 변경까지)' })
    expect(summary.ok && summary.expires).toBe('2026. 12. 30. 09:00 (한국 시간)')
  })

  it('reports expiry and revocation, revocation first', () => {
    const at = Date.parse(valid.expiresAt)
    expect(summarizeMandate(valid, at)).toMatchObject({ status: 'expired' })
    expect(summarizeMandate({ ...valid, revoked: true }, at)).toMatchObject({ status: 'revoked' })
  })

  it('rejects malformed limits, tiers and dates per field', () => {
    for (const bad of ['', '0', '-1', '1e3', '1.0000001', 'abc', '1,000', NaN, Infinity, null, {}, []]) {
      const summary = summarizeMandate({ ...valid, perTransactionUsdc: bad }, NOW)
      expect(summary.ok).toBe(false)
      expect(!summary.ok && summary.errors.perTransactionUsdc).toMatch(KOREAN)
    }
    expect(summarizeMandate({ ...valid, dailyUsdc: '5' }, NOW)).toMatchObject({ ok: false, errors: { dailyUsdc: expect.stringMatching(KOREAN) } })
    for (const tier of [-1, 4, 1.5, '2', null]) expect(summarizeMandate({ ...valid, maxToolTier: tier }, NOW).ok).toBe(false)
    for (const at of ['', 'soon', '2026-12-30T00:00:00', NaN, 9e15, null]) expect(summarizeMandate({ ...valid, expiresAt: at }, NOW).ok).toBe(false)
    expect(summarizeMandate(null as never, NOW).ok).toBe(false)
  })

  it('keeps micro-USDC precision', () => {
    expect(parseUsdc('0.000001')).toBe(BigInt(1))
    expect(formatUsdc(BigInt(0))).toBe('0 USDC')
    expect(formatUsdc(parseUsdc('1000000')!)).toBe('1,000,000 USDC')
  })
})

describe('receipts', () => {
  const receipt = {
    requestId: 'req-1',
    reqHash: 'a'.repeat(64),
    nonce: 'n-1',
    signer: 'key-1',
    signature: 'b'.repeat(128),
    issuedAt: '2026-12-28T00:00:00Z',
  }
  const check = (over: Record<string, unknown> = {}) => prevalidateReceipt(JSON.stringify({ ...receipt, ...over }), NOW)
  const good = check()
  if (!good.ok) throw new Error('fixture must pre-validate')
  const { fields } = good

  it('accepts a well-formed receipt, wrapped or snake_case, however old', () => {
    expect(fields).toMatchObject({ requestId: 'req-1', nonce: 'n-1', signer: 'key-1' })
    expect(prevalidateReceipt(JSON.stringify({ receipt }), NOW).ok).toBe(true)
    expect(check({ requestId: undefined, request_id: 'req-1', issuedAt: '2020-01-01T00:00:00Z' }).ok).toBe(true)
    expect(check({ issuedAt: undefined })).toMatchObject({ ok: true, warnings: [expect.stringMatching(KOREAN)] })
  })

  it('handles malformed input without throwing', () => {
    for (const raw of ['', '  ', '{', 'null', '[]', '1', '"x"', 'x'.repeat(64_001), null, undefined, {}]) {
      expect(prevalidateReceipt(raw, NOW)).toMatchObject({ ok: false, error: { code: 'malformed_receipt' } })
    }
    for (const name of ['requestId', 'reqHash', 'nonce', 'signer']) {
      expect(check({ [name]: undefined })).toMatchObject({ ok: false, problems: [`${name} 항목이 없습니다.`] })
    }
    expect(check({ reqHash: 'short' }).ok).toBe(false)
    expect(check({ signature: 'short' }).ok).toBe(false)
    expect(check({ issuedAt: 'yesterday' }).ok).toBe(false)
  })

  it('separates a missing signature and a future timestamp', () => {
    expect(check({ signature: undefined })).toMatchObject({ error: { code: 'missing_signature' } })
    expect(check({ issuedAt: NOW + 300_000 }).ok).toBe(true)
    expect(check({ issuedAt: NOW + 300_001 })).toMatchObject({ error: { code: 'clock_skew' } })
  })

  it('claims a match only when all three values were compared', () => {
    const full = { requestId: 'req-1', reqHash: receipt.reqHash, nonce: 'n-1' }
    expect(correlateReceipt(fields, full).state).toBe('matched')
    expect(correlateReceipt(fields, {}).state).toBe('not_checked')
    expect(correlateReceipt(fields, { requestId: 'req-1' }).state).toBe('not_checked')
    expect(correlateReceipt(fields, { ...full, nonce: 'n-2' })).toMatchObject({ state: 'mismatched', mismatched: ['nonce'] })
  })

  it('believes only an explicit, uncontradicted verdict', () => {
    expect(interpretVerifyResponse(200, { verified: true }, fields).state).toBe('verified')
    expect(interpretVerifyResponse(200, { ok: true, valid: true, signer: 'key-1' }, fields).state).toBe('verified')
    for (const body of [{}, { ok: true }, { valid: 'true' }, { valid: true, verified: false }, { valid: true, error: 'x' }, { valid: true, signer: 'other' }, { valid: true, nonce: 'other' }]) {
      expect(interpretVerifyResponse(200, body, fields).state).toBe('rejected')
    }
    expect(interpretVerifyResponse(400, { valid: true }, fields).state).toBe('rejected')
    expect(interpretVerifyResponse(200, { valid: false }, fields)).toMatchObject({ error: { code: 'invalid_signature' } })
    expect(interpretVerifyResponse(409, { error: 'nonce_replayed' }, fields)).toMatchObject({ error: { code: 'replay_nonce' } })
    for (const status of [404, 405, 429, 500, 503]) {
      expect(interpretVerifyResponse(status, { valid: true }, fields)).toMatchObject({ state: 'unverified', error: { code: 'verifier_unavailable' } })
    }
    expect(interpretVerifyResponse(200, null, fields).state).toBe('unverified')
  })
})

describe('pages render on the server', () => {
  it('/trust has every section', () => {
    const html = renderToStaticMarkup(createElement(TrustPage))
    for (const id of ['start', 'mandate', 'receipt', 'escrow', 'errors']) expect(html).toContain(`id="${id}"`)
    expect(html).toContain('lang="ko"')
  })

  it('/start links to the trust stack and keeps its existing links', () => {
    const html = renderToStaticMarkup(createElement(StartPage))
    for (const href of ['/trust', '/api/harness/hanul', '/.well-known/agent.json', '/dashboard', '/explore', '/agents', '/sign-up', '/mine', '/live', '/api/fleet', '/doctor']) {
      expect(html).toContain(`href="${href}"`)
    }
    expect(html).toContain('/api/github/oauth/start?next=/start')
    for (const id of ['requester', 'worker']) expect(html).toContain(`id="${id}"`)
  })
})
