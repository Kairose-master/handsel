'use client'

import { useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'

type ClientId = 'hanul' | 'mcp' | 'a2a'

const CLIENTS: ReadonlyArray<{ id: ClientId; name: string; path: string; help: string }> = [
  { id: 'hanul', name: '한울(Hanul)', path: '/api/harness/hanul', help: '한울의 하네스 연동 설정에 이 주소를 추가하세요.' },
  { id: 'mcp', name: 'MCP', path: '/api/mcp', help: 'Claude나 ChatGPT의 커넥터 설정에 이 주소를 추가하세요.' },
  { id: 'a2a', name: 'A2A', path: '/.well-known/agent.json', help: 'A2A 클라이언트에 이 Agent Card 주소를 등록하세요.' },
]

const STEPS = ['클라이언트 연결', '위임 범위 동의', '영수증·에스크로 확인'] as const

/**
 * Guidance only. The current step is view state and proves nothing, so it is
 * neither stored nor sent; every real check happens on a signed request.
 */
export function OnboardingWizard({ origin }: { origin: string }) {
  const [step, setStep] = useState(0)
  const [clientId, setClientId] = useState<ClientId>('hanul')
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const client = CLIENTS.find((c) => c.id === clientId) ?? CLIENTS[0]
  const url = `${origin}${client.path}`

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  return (
    <div className="rounded-lg border border-border bg-card p-4 sm:p-6">
      <ol className="grid grid-cols-3 gap-2" aria-label="빠른 시작 단계">
        {STEPS.map((label, i) => (
          <li key={label}>
            <button
              type="button"
              onClick={() => setStep(i)}
              aria-current={i === step ? 'step' : undefined}
              className={`flex h-full min-h-11 w-full flex-col gap-1 rounded-md border-t-2 px-1 pt-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm ${
                i === step ? 'border-primary font-semibold text-foreground' : 'border-border text-muted-foreground hover:text-foreground'
              }`}
            >
              <span>{i + 1}단계</span>
              <span>{label}</span>
            </button>
          </li>
        ))}
      </ol>

      <div className="mt-6 sm:min-h-52">
        {step === 0 && (
          <div className="space-y-4">
            <h3 className="font-semibold">사용 중인 클라이언트를 고르세요</h3>
            <div className="flex flex-wrap gap-2" role="group" aria-label="클라이언트">
              {CLIENTS.map((c) => (
                <Button
                  key={c.id}
                  variant={c.id === clientId ? 'default' : 'outline'}
                  aria-pressed={c.id === clientId}
                  className="h-11 px-4"
                  onClick={() => {
                    setClientId(c.id)
                    setCopyState('idle')
                  }}
                >
                  {c.name}
                </Button>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">{client.help}</p>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <code className="min-w-0 flex-1 rounded-md border border-border bg-muted/40 px-3 py-3 text-xs break-all">{url}</code>
              <Button variant="outline" className="h-11 px-4" onClick={copy}>
                {copyState === 'copied' ? <Check aria-hidden /> : <Copy aria-hidden />}
                {copyState === 'copied' ? '복사됨' : '주소 복사'}
              </Button>
            </div>
            <p aria-live="polite" className="text-sm text-destructive empty:hidden">
              {copyState === 'failed' ? '복사하지 못했습니다. 주소를 직접 선택해 복사하세요.' : ''}
            </p>
          </div>
        )}
        {step === 1 && (
          <div className="space-y-4">
            <h3 className="font-semibold">얼마까지, 어떤 도구를 맡길지 정하세요</h3>
            <p className="text-sm leading-relaxed text-muted-foreground">
              AP2 맨데이트는 에이전트에게 주는 위임장입니다. 건별 상한, 일일 상한, 도구 등급, 만료 시각을 정하고 클라이언트에서 서명합니다. 범위를 벗어난 요청은 실행되지 않습니다.
            </p>
            <a href="#mandate" className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">
              위임 범위 정하기
            </a>
          </div>
        )}
        {step === 2 && (
          <div className="space-y-4">
            <h3 className="font-semibold">결과는 영수증과 독립 평가로 확인하세요</h3>
            <p className="text-sm leading-relaxed text-muted-foreground">
              서명 영수증에는 확인에 필요한 정보가 모두 들어 있어 로그인 상태나 서버의 기억에 의존하지 않습니다. 대금은 요청자도 작업자도 아닌 평가자가 채점할 때까지 에스크로에 보관됩니다.
            </p>
            <div className="flex flex-wrap gap-x-6">
              <a href="#receipt" className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">
                영수증 검증하기
              </a>
              <a href="#escrow" className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">
                에스크로 단계 보기
              </a>
            </div>
          </div>
        )}
      </div>

      <div className="mt-6 flex justify-between border-t border-border pt-4">
        <Button variant="ghost" className="h-11 px-4" disabled={step === 0} onClick={() => setStep(step - 1)}>
          <ArrowLeft aria-hidden />
          이전
        </Button>
        {step < STEPS.length - 1 && (
          <Button className="h-11 px-4" onClick={() => setStep(step + 1)}>
            다음
            <ArrowRight aria-hidden />
          </Button>
        )}
      </div>
    </div>
  )
}
