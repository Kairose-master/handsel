'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle, Loader2, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { TrustEmptyState, TrustErrorBanner } from '@/components/trust/TrustErrorBanner'
import {
  correlateReceipt,
  interpretVerifyResponse,
  prevalidateReceipt,
  trustError,
  type Correlation,
  type ReceiptExpectation,
  type ReceiptFields,
  type TrustErrorView,
} from '@/lib/trust/ux-models'

const VERIFY_TIMEOUT_MS = 15_000

type Result =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'error'; error: TrustErrorView; problems: string[]; fields?: ReceiptFields }
  | { kind: 'verified'; fields: ReceiptFields; correlation: Correlation; warnings: string[] }

const EXPECTED = [
  { name: 'requestId', label: '요청 ID (requestId)' },
  { name: 'reqHash', label: '요청 해시 (reqHash)' },
  { name: 'nonce', label: '논스 (nonce)' },
] as const

export function ReceiptVerifierPanel() {
  const id = useId()
  const [raw, setRaw] = useState('')
  const [expected, setExpected] = useState<ReceiptExpectation>({})
  const [result, setResult] = useState<Result>({ kind: 'idle' })
  const pending = useRef<AbortController | null>(null)

  useEffect(() => () => pending.current?.abort(), [])

  // A verdict belongs to the exact text it was computed from. Any edit clears
  // it and abandons an answer still in flight.
  const invalidate = () => {
    pending.current?.abort()
    pending.current = null
    setResult({ kind: 'idle' })
  }

  const verify = async () => {
    pending.current?.abort()
    pending.current = null
    const checked = prevalidateReceipt(raw, Date.now())
    if (!checked.ok) {
      setResult({ kind: 'error', error: checked.error, problems: checked.problems })
      return
    }
    const { fields, receipt, warnings } = checked
    const correlation = correlateReceipt(fields, expected)
    if (correlation.state === 'mismatched') {
      setResult({
        kind: 'error',
        error: trustError('correlation_mismatch'),
        problems: correlation.mismatched.map((name) => `${name} 값이 다릅니다.`),
        fields,
      })
      return
    }

    const controller = new AbortController()
    pending.current = controller
    setResult({ kind: 'busy' })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, VERIFY_TIMEOUT_MS)
    let next: Result
    try {
      const response = await fetch('/api/receipts/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ receipt }),
        cache: 'no-store',
        signal: controller.signal,
      })
      // A non-JSON body is read as "no answer", never as a pass.
      const text = await response.text()
      let body: unknown = null
      try {
        body = JSON.parse(text)
      } catch {
        /* interpretVerifyResponse treats null as unverified */
      }
      const outcome = interpretVerifyResponse(response.status, body, fields)
      next =
        outcome.state === 'verified'
          ? { kind: 'verified', fields, correlation, warnings }
          : { kind: 'error', error: outcome.error, problems: [], fields }
    } catch {
      next = { kind: 'error', error: trustError(timedOut ? 'verifier_unavailable' : 'network_offline'), problems: [], fields }
    } finally {
      clearTimeout(timer)
    }
    if (pending.current !== controller) return
    pending.current = null
    setResult(next)
  }

  const busy = result.kind === 'busy'
  const fields = result.kind === 'verified' || result.kind === 'error' ? result.fields : undefined
  const matched = result.kind === 'verified' && result.correlation.state === 'matched'

  return (
    <div className="space-y-5 rounded-lg border border-border bg-card p-4 sm:p-6">
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          void verify()
        }}
      >
        <div className="space-y-1.5">
          <label htmlFor={`${id}-raw`} className="text-sm font-medium">
            서명 영수증 JSON
          </label>
          <textarea
            id={`${id}-raw`}
            rows={8}
            spellCheck={false}
            autoComplete="off"
            value={raw}
            onChange={(e) => {
              setRaw(e.target.value)
              invalidate()
            }}
            placeholder={'{\n  "requestId": "…",\n  "reqHash": "…",\n  "nonce": "…",\n  "signer": "…",\n  "signature": "…"\n}'}
            aria-describedby={`${id}-note`}
            className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm"
          />
          <p id={`${id}-note`} className="text-sm text-muted-foreground">
            서명 확인을 위해 Handsel 서버로 전송됩니다. 개인키나 비밀번호는 붙여넣지 마세요.
          </p>
        </div>

        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">내가 보낸 요청과 대조 (선택)</legend>
          <p className="text-sm text-muted-foreground">세 값을 모두 넣어야 내 요청에 대한 영수증인지 확인할 수 있습니다.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            {EXPECTED.map(({ name, label }) => (
              <div key={name} className="space-y-1.5">
                <label htmlFor={`${id}-${name}`} className="text-sm">
                  {label}
                </label>
                <Input
                  id={`${id}-${name}`}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-11 font-mono"
                  value={expected[name] ?? ''}
                  onChange={(e) => {
                    setExpected({ ...expected, [name]: e.target.value })
                    invalidate()
                  }}
                />
              </div>
            ))}
          </div>
        </fieldset>

        <Button type="submit" disabled={busy} className="h-11 w-full px-5 sm:w-auto">
          {busy && <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />}
          {busy ? '검증 중' : '영수증 검증'}
        </Button>
      </form>

      <div aria-live="polite" className="space-y-4">
        {result.kind === 'idle' && <TrustEmptyState title="아직 검증한 영수증이 없습니다" description="영수증을 붙여넣고 검증하면 서명자와 요청 정보가 여기에 표시됩니다." />}
        {result.kind === 'error' && <TrustErrorBanner error={result.error} problems={result.problems} onRetry={() => void verify()} />}
        {result.kind === 'verified' && (
          <div className={`flex items-start gap-3 rounded-lg border p-4 text-sm ${matched ? 'border-success/40 bg-success/10' : 'border-warning/40 bg-warning/10'}`}>
            {matched ? <ShieldCheck aria-hidden className="mt-0.5 size-5 shrink-0 text-success" /> : <AlertTriangle aria-hidden className="mt-0.5 size-5 shrink-0 text-warning" />}
            <div className="space-y-1">
              <p className="font-semibold">{matched ? '서명이 유효하고 내 요청과 일치합니다' : '서명은 유효하지만 내 요청과 대조하지 않았습니다'}</p>
              <p className="leading-relaxed">
                {matched ? '' : '위에 요청 ID, 요청 해시, 논스를 모두 입력해 다시 검증하세요. '}
                아래 서명자가 거래하려는 상대의 키인지도 확인하세요. 유효한 영수증이 작업 품질이나 지급 완료를 뜻하지는 않습니다.
              </p>
              {result.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
          </div>
        )}
        {fields && (
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">{result.kind === 'verified' ? '검증된 영수증 정보' : '영수증에 적힌 값 (검증되지 않음)'}</h3>
            <dl className="divide-y divide-border rounded-lg border border-border text-sm">
              {(['signer', 'requestId', 'reqHash', 'nonce'] as const).map((name) => (
                <div key={name} className="grid gap-1 px-4 py-3 sm:grid-cols-[8rem_1fr]">
                  <dt className="text-muted-foreground">{name === 'signer' ? '서명자' : name}</dt>
                  <dd className="font-mono text-xs break-all sm:text-sm">{fields[name]}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>
    </div>
  )
}
