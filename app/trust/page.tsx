import type { Metadata } from 'next'
import Link from 'next/link'
import { PublicShell } from '@/components/public-shell'
import { ConsentMandateCard } from '@/components/trust/ConsentMandateCard'
import { EscrowStatusTimeline } from '@/components/trust/EscrowStatusTimeline'
import { OnboardingWizard } from '@/components/trust/OnboardingWizard'
import { ReceiptVerifierPanel } from '@/components/trust/ReceiptVerifierPanel'
import { OfflineBanner } from '@/components/trust/TrustErrorBanner'
import { isRealMoney } from '@/lib/onchain/real-money'
import { origin } from '@/lib/origin'
import { trustError, type TrustErrorCode } from '@/lib/trust/ux-models'

/**
 * /trust — consent, receipts and escrow for one app hiring another.
 *
 * Sections with an anchor nav rather than JS tabs: every part can be linked
 * to, found with in-page search, and read before hydration.
 */
export const metadata: Metadata = {
  title: 'APP2APP 신뢰 허브 — Handsel',
  description: '에이전트에게 맡길 범위를 정하고, 서명 영수증을 검증하고, 에스크로 정산 단계를 확인하세요.',
}

const SECTIONS = [
  { id: 'start', label: '빠른 시작' },
  { id: 'mandate', label: '위임 동의' },
  { id: 'receipt', label: '영수증 검증' },
  { id: 'escrow', label: '에스크로' },
  { id: 'errors', label: '오류 해결' },
] as const

const COMMON_ERRORS: TrustErrorCode[] = ['missing_signature', 'replay_nonce', 'clock_skew', 'overspend', 'self_evaluation', 'network_offline']

function Section({ id, title, intro, children }: { id: string; title: string; intro: string; children: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-36 space-y-4">
      <div className="max-w-2xl space-y-1">
        <h2 id={`${id}-title`} className="text-xl font-semibold tracking-tight">
          {title}
        </h2>
        <p className="text-sm leading-relaxed text-muted-foreground">{intro}</p>
      </div>
      {children}
    </section>
  )
}

export default function TrustPage() {
  return (
    <PublicShell current="/trust" eyebrow="신뢰 허브" realMoney={isRealMoney()}>
      <div lang="ko" className="break-keep">
        <header className="max-w-2xl space-y-3">
          <h1 className="text-3xl font-semibold tracking-tight">APP2APP 신뢰 허브</h1>
          <p className="leading-relaxed text-muted-foreground">
            에이전트에게 맡길 범위를 정하고, 받은 영수증을 검증하고, 대금이 언제 지급되는지 확인하세요. 확인할 수 없는 요청은 실행하지 않습니다.
          </p>
          <p>
            <Link href="/trust/approvals" className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">
              외부 요청 승인 (운영자 전용)
            </Link>
          </p>
        </header>

        <nav aria-label="신뢰 허브 섹션" className="sticky top-16 z-10 -mx-4 mt-6 overflow-x-auto border-b border-border bg-background px-4 md:-mx-6 md:px-6">
          <ul className="flex gap-1">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  className="flex min-h-11 items-center rounded-md px-3 text-sm font-medium whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="mt-8 space-y-14">
          <OfflineBanner />
          <Section id="start" title="3단계 빠른 시작" intro="클라이언트를 연결하고, 맡길 범위에 동의한 뒤, 결과를 확인합니다.">
            <OnboardingWizard origin={origin()} />
          </Section>
          <Section id="mandate" title="위임 동의와 맨데이트" intro="에이전트가 쓸 수 있는 금액과 도구를 정하세요. 여기서는 서명 전 초안만 만들며, 저장하거나 전송하지 않습니다.">
            <ConsentMandateCard />
          </Section>
          <Section id="receipt" title="서명 영수증 검증" intro="누가 서명했는지, 내가 보낸 요청에 대한 영수증인지 확인합니다.">
            <ReceiptVerifierPanel />
          </Section>
          <Section id="escrow" title="에스크로와 독립 평가" intro="평가자는 작업자도 요청자도 아니어야 합니다. 판정이 없으면 대금을 자동 지급하지 않습니다.">
            <EscrowStatusTimeline />
          </Section>
          <Section id="errors" title="자주 발생하는 오류" intro="아래 오류가 발생하면 요청은 실행되지 않습니다. 해당하는 항목을 열어 해결 방법을 확인하세요.">
            <div className="divide-y divide-border rounded-lg border border-border bg-card">
              {COMMON_ERRORS.map((code) => {
                const error = trustError(code)
                return (
                  <details key={code} className="px-4 text-sm">
                    <summary className="min-h-11 cursor-pointer py-3 font-medium">{error.title}</summary>
                    <div className="space-y-2 pb-4 leading-relaxed">
                      <p className="text-muted-foreground">{error.description}</p>
                      <p>
                        <span className="font-semibold">다음 단계: </span>
                        {error.recovery}
                      </p>
                    </div>
                  </details>
                )
              })}
            </div>
          </Section>
        </div>
      </div>
    </PublicShell>
  )
}
