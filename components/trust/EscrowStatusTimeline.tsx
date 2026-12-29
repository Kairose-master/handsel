'use client'

import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TrustErrorBanner } from '@/components/trust/TrustErrorBanner'
import { mapEscrowTimeline, type EscrowSnapshot, type EscrowStageState } from '@/lib/trust/ux-models'

const PARTIES = { requester: '요청자 A', solver: '작업자 B', evaluator: '평가자 C' }

const EXAMPLES: ReadonlyArray<{ label: string; snapshot: EscrowSnapshot }> = [
  { label: '채점 대기', snapshot: { ...PARTIES, status: 'submitted' } },
  { label: '미판정', snapshot: { ...PARTIES, status: 'graded', passed: null } },
  { label: '불통과', snapshot: { ...PARTIES, status: 'graded', passed: false } },
  { label: '이의제기 창', snapshot: { ...PARTIES, status: 'challenge', passed: true } },
  { label: '분쟁 중', snapshot: { ...PARTIES, status: 'disputed', passed: true } },
  { label: '정산 완료', snapshot: { ...PARTIES, status: 'settled', passed: true } },
  { label: '자기 채점', snapshot: { ...PARTIES, evaluator: PARTIES.solver, status: 'graded', passed: true } },
]

const STATE_LABEL: Record<EscrowStageState, string> = { done: '완료', current: '진행 중', upcoming: '예정', blocked: '중단' }

const DOT: Record<EscrowStageState, string> = {
  done: 'border-primary bg-primary text-primary-foreground',
  current: 'border-primary bg-background text-primary',
  upcoming: 'border-border bg-background text-muted-foreground',
  blocked: 'border-destructive bg-destructive text-destructive-foreground',
}

function Timeline({ snapshot }: { snapshot: EscrowSnapshot }) {
  const view = mapEscrowTimeline(snapshot)
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <ol>
        {view.stages.map((stage, i) => (
          <li key={stage.id} aria-current={stage.state === 'current' || stage.state === 'blocked' ? 'step' : undefined} className="relative flex gap-3 pb-5 last:pb-0">
            {i < view.stages.length - 1 && <span aria-hidden className="absolute top-7 bottom-0 left-3.5 w-px bg-border" />}
            <span aria-hidden className={`flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold ${DOT[stage.state]}`}>
              {stage.state === 'done' ? <Check className="size-4" /> : stage.state === 'blocked' ? <X className="size-4" /> : i + 1}
            </span>
            <div className="pt-0.5 text-sm">
              <p className={stage.state === 'upcoming' ? 'text-muted-foreground' : 'font-semibold'}>
                {stage.label} <span className="text-xs font-normal text-muted-foreground">{STATE_LABEL[stage.state]}</span>
              </p>
              <p className="mt-0.5 text-muted-foreground">{stage.description}</p>
            </div>
          </li>
        ))}
      </ol>
      <div aria-live="polite" className="space-y-3">
        <p className="text-lg font-semibold">{view.headline}</p>
        {view.error ? <TrustErrorBanner error={view.error} /> : <p className="text-sm leading-relaxed text-muted-foreground">{view.detail}</p>}
      </div>
    </div>
  )
}

/** Pass `snapshot` for a real job. Without one, it shows labelled examples. */
export function EscrowStatusTimeline({ snapshot }: { snapshot?: EscrowSnapshot }) {
  const [selected, setSelected] = useState(1)
  return (
    <div className="space-y-6 rounded-lg border border-border bg-card p-4 sm:p-6">
      {!snapshot && (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">실제 거래가 아닌 예시입니다. 상태를 골라 대금이 어떻게 처리되는지 확인하세요.</p>
          <div role="group" aria-label="예시 상태" className="flex flex-wrap gap-2">
            {EXAMPLES.map((example, i) => (
              <Button key={example.label} variant={i === selected ? 'default' : 'outline'} aria-pressed={i === selected} className="h-11 px-3" onClick={() => setSelected(i)}>
                {example.label}
              </Button>
            ))}
          </div>
        </div>
      )}
      <Timeline snapshot={snapshot ?? EXAMPLES[selected].snapshot} />

      <div className="space-y-3 border-t border-border pt-6">
        <h3 className="font-semibold">분쟁과 항소는 다릅니다</h3>
        <dl className="grid gap-5 text-sm sm:grid-cols-2">
          <div className="space-y-1">
            <dt className="font-medium">분쟁 (Dispute)</dt>
            <dd className="leading-relaxed text-muted-foreground">
              요청자가 제출된 결과의 정산에 반대하는 절차입니다. 중재자가 지급 또는 환불을 결정합니다. V2 컨트랙트에서는 기한까지 결정이 없으면 작업자에게 지급됩니다.
            </dd>
          </div>
          <div className="space-y-1">
            <dt className="font-medium">항소 (Appeal)</dt>
            <dd className="leading-relaxed text-muted-foreground">
              작업자가 불통과 판정을 다시 확인해 달라는 절차입니다. 판정 후 6시간 안에 한 번만 신청할 수 있고, 항소만으로 대금이 움직이지는 않습니다. 미판정은 뒤집을 판정이 없어 항소 대상이 아닙니다.
            </dd>
          </div>
        </dl>
        <p className="text-sm leading-relaxed text-muted-foreground">
          미판정은 통과로 처리되지 않습니다. 다만 V2에서 검토 기한이 지나면 누구나 기한 만료 처리를 실행할 수 있고, 이때 대금은 요청자에게 환불되며 컨트랙트에 정해진 일부(최대 20%)는 작업자 측에 돌아갑니다.
        </p>
      </div>
    </div>
  )
}
