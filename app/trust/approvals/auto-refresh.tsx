'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'

const EVERY_MS = 10_000
/** New content must not move a button, or change what it approves, just as the owner reaches for it. */
const SETTLE_MS = 3_000
const FIELDS = 'textarea, input:not([type="hidden"])'

type Field = Pick<HTMLInputElement, 'value' | 'defaultValue'>

/** Whether a refresh could disturb the owner: a field has the cursor, or holds text not sent yet. */
export const isEditing = (active: Pick<Element, 'matches'> | null, fields: Iterable<Field>) =>
  Boolean(active?.matches(FIELDS)) || [...fields].some((field) => field.value !== field.defaultValue)

const editingNow = () => isEditing(document.activeElement, document.querySelectorAll<HTMLInputElement>(FIELDS))

export function AutoRefresh() {
  const router = useRouter()
  const [on, setOn] = useState(true)
  const [editing, setEditing] = useState(false)
  const [pending, startTransition] = useTransition()

  useEffect(() => {
    let touchedAt = 0
    let sending = false
    const check = () => setEditing(editingNow())
    const touched = () => void (touchedAt = Date.now())
    // A refresh that fails reloads the page, which would abandon a decision being sent.
    const submitted = () => void (sending = true)
    const shown = () => {
      sending = false // also when the browser restores this page with Back
      check()
    }
    const timer = setInterval(() => {
      check()
      if (!on || sending || document.hidden || !navigator.onLine || editingNow() || Date.now() - touchedAt < SETTLE_MS) return
      startTransition(() => router.refresh())
    }, EVERY_MS)

    const listeners = [
      ['focusin', check],
      ['focusout', () => setTimeout(check)], // the next field has focus only afterwards
      ['input', check],
      ['pointerdown', touched],
      ['pointermove', touched],
      ['keydown', touched],
      ['scroll', touched],
      ['submit', submitted],
    ] as const
    for (const [type, listener] of listeners) document.addEventListener(type, listener, { passive: true })
    window.addEventListener('pageshow', shown)
    check() // the browser may have restored text
    return () => {
      clearInterval(timer)
      for (const [type, listener] of listeners) document.removeEventListener(type, listener)
      window.removeEventListener('pageshow', shown)
    }
  }, [on, router])

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-4 py-2 text-sm">
      <p role="status" className="text-muted-foreground">
        {!on ? '자동 새로고침 일시정지' : editing ? '자동 새로고침 일시정지 (입력 중)' : '자동 새로고침 켜짐'}
      </p>
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="h-11 px-4" onClick={() => setOn(!on)}>
          {on ? '일시정지' : '다시 켜기'}
        </Button>
        <Button type="button" variant="outline" className="h-11 px-4" disabled={pending} onClick={() => startTransition(() => router.refresh())}>
          지금 새로고침
        </Button>
      </div>
    </div>
  )
}
