'use client'

import { useSyncExternalStore } from 'react'
import { Inbox, RotateCcw, ShieldX, WifiOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { trustError, type TrustErrorView } from '@/lib/trust/ux-models'

/** One stopped request: what happened, why it stopped, what to do next. */
export function TrustErrorBanner({
  error,
  problems = [],
  onRetry,
}: {
  error: TrustErrorView
  /** Specific findings, such as which receipt fields are missing. */
  problems?: string[]
  /** Offered only when repeating the same request can succeed. */
  onRetry?: () => void
}) {
  const Icon = error.code === 'network_offline' ? WifiOff : ShieldX
  // "We could not check" is a warning; "we checked and refused" is an error.
  const tone =
    error.retryable || error.code === 'indeterminate'
      ? { box: 'border-warning/40 bg-warning/10', icon: 'text-warning' }
      : { box: 'border-destructive/40 bg-destructive/10', icon: 'text-destructive' }
  return (
    <div role="alert" className={`flex items-start gap-3 rounded-lg border p-4 text-sm text-foreground ${tone.box}`}>
      <Icon aria-hidden className={`mt-0.5 size-5 shrink-0 ${tone.icon}`} />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="font-semibold">{error.title}</p>
        <p className="leading-relaxed">{error.description}</p>
        {problems.length > 0 && (
          <ul className="list-disc space-y-1 pl-5">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
        <p className="leading-relaxed">
          <span className="font-semibold">다음 단계: </span>
          {error.recovery}
        </p>
        {onRetry && error.retryable && (
          <Button variant="outline" className="h-11 px-4" onClick={onRetry}>
            <RotateCcw aria-hidden />
            다시 시도
          </Button>
        )}
      </div>
    </div>
  )
}

export function TrustEmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex flex-col items-center gap-1 rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm">
      <Inbox aria-hidden className="mb-1 size-5 text-muted-foreground" />
      <p className="font-medium">{title}</p>
      <p className="max-w-md text-muted-foreground">{description}</p>
    </div>
  )
}

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange)
  window.addEventListener('offline', onChange)
  return () => {
    window.removeEventListener('online', onChange)
    window.removeEventListener('offline', onChange)
  }
}

/** Appears while the browser reports no connection, and leaves by itself. */
export function OfflineBanner() {
  const online = useSyncExternalStore(subscribe, () => navigator.onLine, () => true)
  return online ? null : <TrustErrorBanner error={trustError('network_offline')} />
}
