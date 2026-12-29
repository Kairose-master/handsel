/** Without input for this long, a visible tab counts as unattended. */
export const IDLE_AFTER_MS = 60_000
/** Up to here an unattended tab doubles its interval; past it, straight to IDLE_EVERY_MS. */
export const MAX_DOUBLED_MS = 120_000
/**
 * The interval of an unattended tab. A serverless Postgres suspends after about
 * five quiet minutes, so anything near that would keep it awake all the same.
 */
export const IDLE_EVERY_MS = 30 * 60_000

// Not `scroll`: pages scroll themselves when new rows arrive, which is not a person.
const INPUT = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove'] as const

type Page = Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>

/**
 * Calls `load` every `everyMs` while someone is there to see the result, and
 * returns the cleanup. The first load stays with the caller.
 *
 * - Hidden tab: no timer. Shown again: one load at once, then `everyMs`.
 * - No input for a minute: the interval doubles, then becomes IDLE_EVERY_MS.
 *   The next input loads at once and returns to `everyMs`.
 *
 * The longest interval is aligned to the clock, so several pollers and tabs
 * wake the database together instead of one after another.
 *
 * For anything that reads the database. A clock on screen needs only setInterval.
 */
export function startPolling(load: () => unknown, everyMs: number, page: Page = document): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = everyMs
  let touchedAt = Date.now()
  let pointerAt = ''

  const run = async () => {
    try {
      await load()
    } catch {
      /* the next tick tries again */
    }
  }
  const schedule = () => {
    clearTimeout(timer)
    if (page.hidden) return
    let wait = delay
    if (delay === IDLE_EVERY_MS) {
      wait = IDLE_EVERY_MS - (Date.now() % IDLE_EVERY_MS)
      if (wait < IDLE_AFTER_MS) wait += IDLE_EVERY_MS
    }
    timer = setTimeout(tick, wait)
  }
  const tick = () => {
    if (Date.now() - touchedAt >= IDLE_AFTER_MS) delay = delay * 2 <= MAX_DOUBLED_MS ? delay * 2 : IDLE_EVERY_MS
    schedule() // before the load, which may call the cleanup
    void run()
  }
  const wake = () => {
    touchedAt = Date.now()
    delay = everyMs
    schedule()
    void run()
  }
  const touched = (event: Event) => {
    if (event.type === 'pointermove') {
      // Browsers also send this when the page moves under a resting pointer.
      const { screenX, screenY } = event as PointerEvent
      const at = `${screenX},${screenY}`
      if (at === pointerAt) return
      pointerAt = at
    }
    if (delay > everyMs) wake()
    else touchedAt = Date.now()
  }
  const visibility = () => (page.hidden ? clearTimeout(timer) : wake())

  const options = { passive: true, capture: true }
  for (const type of INPUT) page.addEventListener(type, touched, options)
  page.addEventListener('visibilitychange', visibility)
  schedule()
  return () => {
    clearTimeout(timer)
    for (const type of INPUT) page.removeEventListener(type, touched, options)
    page.removeEventListener('visibilitychange', visibility)
  }
}
