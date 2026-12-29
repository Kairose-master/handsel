'use client'

import { useEffect, useId, useState } from 'react'
import { Ban, Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { TrustErrorBanner } from '@/components/trust/TrustErrorBanner'
import {
  HARD_BLOCKED_SCOPES,
  TOOL_TIERS,
  summarizeMandate,
  trustError,
  type MandateField,
  type MandateInput,
  type ToolTier,
} from '@/lib/trust/ux-models'

const DURATIONS = [
  { hours: 1, label: '1시간' },
  { hours: 24, label: '24시간' },
  { hours: 168, label: '7일' },
] as const

type Draft = MandateInput & { perTransactionUsdc: string; dailyUsdc: string; maxToolTier: ToolTier; expiresAt: string }

const SELECT =
  'h-11 w-full rounded-md border border-input bg-background px-3 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm'

/**
 * Prepares the terms of a mandate. It cannot grant one: authority comes from
 * the Ed25519 signature the reader's own client adds, so the output here is an
 * unsigned draft, labelled as one, and nothing is stored or sent.
 */
export function ConsentMandateCard() {
  const id = useId()
  const [perTransaction, setPerTransaction] = useState('5')
  const [daily, setDaily] = useState('20')
  const [tier, setTier] = useState<ToolTier>(1)
  const [hours, setHours] = useState<number>(24)
  const [errors, setErrors] = useState<Partial<Record<MandateField, string>>>({})
  const [draft, setDraft] = useState<Draft | null>(null)
  const [revoked, setRevoked] = useState(false)
  const [now, setNow] = useState(0)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  // Flip to "expired" at the moment it happens, not at the next click.
  useEffect(() => {
    if (!draft || revoked) return
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Date.parse(draft.expiresAt) - Date.now()) + 50)
    return () => clearTimeout(timer)
  }, [draft, revoked])

  const consent = (event: React.FormEvent) => {
    event.preventDefault()
    const at = Date.now()
    const next: Draft = {
      perTransactionUsdc: perTransaction.trim(),
      dailyUsdc: daily.trim(),
      maxToolTier: tier,
      expiresAt: new Date(at + hours * 3_600_000).toISOString(),
    }
    const checked = summarizeMandate(next, at)
    if (!checked.ok) {
      setErrors(checked.errors)
      return
    }
    setErrors({})
    setNow(at)
    setRevoked(false)
    setCopyState('idle')
    setDraft(next)
  }

  const summary = draft ? summarizeMandate({ ...draft, revoked }, now) : null
  const draftJson = draft
    ? JSON.stringify(
        {
          type: 'ap2-mandate-draft',
          signed: false,
          limits: { perTransactionUsdc: draft.perTransactionUsdc, dailyUsdc: draft.dailyUsdc },
          maxToolTier: draft.maxToolTier,
          hardBlocked: HARD_BLOCKED_SCOPES,
          expiresAt: draft.expiresAt,
        },
        null,
        2,
      )
    : ''

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(draftJson)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  const amountField = (field: 'perTransactionUsdc' | 'dailyUsdc', label: string, value: string, set: (v: string) => void) => (
    <div className="space-y-1.5">
      <label htmlFor={`${id}-${field}`} className="text-sm font-medium">
        {label} (USDC)
      </label>
      <Input
        id={`${id}-${field}`}
        inputMode="decimal"
        autoComplete="off"
        className="h-11"
        value={value}
        onChange={(e) => set(e.target.value)}
        aria-invalid={Boolean(errors[field])}
        aria-describedby={errors[field] ? `${id}-${field}-error` : undefined}
      />
      {errors[field] && (
        <p id={`${id}-${field}-error`} role="alert" className="text-sm text-destructive">
          {errors[field]}
        </p>
      )}
    </div>
  )

  return (
    <div className="space-y-5 rounded-lg border border-border bg-card p-4 sm:p-6">
      {!draft && (
        <form onSubmit={consent} noValidate className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            {amountField('perTransactionUsdc', '건별 상한', perTransaction, setPerTransaction)}
            {amountField('dailyUsdc', '일일 상한', daily, setDaily)}
            <div className="space-y-1.5">
              <label htmlFor={`${id}-tier`} className="text-sm font-medium">
                허용할 도구 등급
              </label>
              <select
                id={`${id}-tier`}
                className={SELECT}
                value={tier}
                onChange={(e) => setTier(Number(e.target.value) as ToolTier)}
                aria-describedby={`${id}-tier-help`}
              >
                {TOOL_TIERS.map((t) => (
                  <option key={t.tier} value={t.tier}>
                    Tier {t.tier}: {t.label}
                  </option>
                ))}
              </select>
              <p id={`${id}-tier-help`} className="text-sm text-muted-foreground">
                {TOOL_TIERS[tier].description}
                {tier > 0 && '. 더 낮은 등급도 함께 허용됩니다.'}
              </p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-hours`} className="text-sm font-medium">
                유효 기간
              </label>
              <select id={`${id}-hours`} className={SELECT} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                {DURATIONS.map((d) => (
                  <option key={d.hours} value={d.hours}>
                    동의한 때부터 {d.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <Button type="submit" className="h-11 w-full px-5 sm:w-auto">
            이 범위에 동의하고 초안 만들기
          </Button>
        </form>
      )}

      {summary?.ok && (
        <div className="space-y-4">
          {summary.status === 'active' ? (
            <p role="status" className="text-sm leading-relaxed">
              <span className="font-semibold">서명 전 초안입니다. </span>
              {summary.sentence} 클라이언트에서 서명해야 효력이 생깁니다.
            </p>
          ) : (
            <TrustErrorBanner error={trustError(summary.status === 'revoked' ? 'mandate_revoked' : 'mandate_expired')} />
          )}
          <dl className="grid gap-x-6 gap-y-3 border-y border-border py-4 text-sm sm:grid-cols-2">
            {[
              ['건별 상한', summary.perTransaction],
              ['일일 상한', summary.daily],
              ['허용 도구', summary.tools],
              ['만료 시각', summary.expires],
            ].map(([term, value]) => (
              <div key={term} className="flex justify-between gap-4 sm:block">
                <dt className="text-muted-foreground">{term}</dt>
                <dd className="text-right font-medium sm:text-left">{value}</dd>
              </div>
            ))}
          </dl>
          {summary.status === 'active' ? (
            <>
              <pre tabIndex={0} aria-label="맨데이트 초안 JSON" className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 text-xs">
                <code>{draftJson}</code>
              </pre>
              <div className="flex flex-wrap gap-2">
                <Button className="h-11 px-4" onClick={copy}>
                  {copyState === 'copied' ? <Check aria-hidden /> : <Copy aria-hidden />}
                  {copyState === 'copied' ? '복사됨' : '초안 복사'}
                </Button>
                <Button variant="destructive" className="h-11 px-4" onClick={() => setRevoked(true)}>
                  즉시 철회
                </Button>
              </div>
              <p aria-live="polite" className="text-sm text-destructive empty:hidden">
                {copyState === 'failed' ? '복사하지 못했습니다. 위 내용을 직접 선택해 복사하세요.' : ''}
              </p>
            </>
          ) : (
            <Button className="h-11 px-4" onClick={() => setDraft(null)}>
              새 맨데이트 작성
            </Button>
          )}
          <p className="text-sm leading-relaxed text-muted-foreground">
            여기서 철회하면 이 초안만 폐기됩니다. 이미 서명해 전달했다면 서명한 클라이언트에서도 반드시 철회하세요.
          </p>
        </div>
      )}

      <div className="flex items-start gap-3 rounded-lg bg-muted/60 p-4 text-sm">
        <Ban aria-hidden className="mt-0.5 size-5 shrink-0 text-destructive" />
        <div className="space-y-1">
          <p className="font-semibold">어떤 등급에서도 차단됩니다</p>
          <p className="leading-relaxed text-muted-foreground">
            <code>credentials</code>(인증 정보)와 <code>payment</code>(결제) 도구의 무단 실행은 허용할 수 없습니다. 결제는 서명된 맨데이트의 한도 안에서만 진행됩니다.
          </p>
        </div>
      </div>
    </div>
  )
}
