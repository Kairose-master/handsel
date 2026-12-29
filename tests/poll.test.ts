/** Screens must stop reading the database when nobody is looking at them. */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDLE_EVERY_MS, startPolling } from '@/lib/poll'

const SECOND = 1000
const MINUTE = 60 * SECOND

class FakePage extends EventTarget {
  hidden = false
  show(visible: boolean) {
    this.hidden = !visible
    this.dispatchEvent(new Event('visibilitychange'))
  }
  input(type: string, at?: [number, number]) {
    this.dispatchEvent(Object.assign(new Event(type), at && { screenX: at[0], screenY: at[1] }))
  }
}

let page: FakePage
let load: ReturnType<typeof vi.fn<() => unknown>>
let stop: () => void
const start = (everyMs = 5 * SECOND) => (stop = startPolling(load, everyMs, page as unknown as Document))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-29T00:01:00Z'))
  page = new FakePage()
  load = vi.fn<() => unknown>()
})
afterEach(() => {
  stop?.()
  vi.useRealTimers()
})

describe('startPolling', () => {
  it('keeps the base interval while someone is using the page', () => {
    start()
    for (let i = 0; i < 60; i++) {
      vi.advanceTimersByTime(5 * SECOND)
      page.input('keydown')
    }
    expect(load).toHaveBeenCalledTimes(60)
  })

  it('does not load on input at the base interval', () => {
    start()
    for (let i = 0; i < 100; i++) page.input('pointermove', [i, 0])
    expect(load).not.toHaveBeenCalled()
  })

  it('stops while hidden, and loads once at once when shown', () => {
    start()
    vi.advanceTimersByTime(5 * SECOND)
    page.show(false)
    load.mockClear()
    vi.advanceTimersByTime(24 * 60 * MINUTE)
    expect(load).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    page.show(true)
    expect(load).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(10 * SECOND)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('sets no timer in a tab opened in the background, nor on input to it', () => {
    page.hidden = true
    start()
    page.input('pointerdown')
    expect(vi.getTimerCount()).toBe(0)
    page.show(true)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('backs off without input, far enough for the database to suspend', () => {
    start()
    vi.advanceTimersByTime(10 * MINUTE)
    load.mockClear()
    vi.advanceTimersByTime(4 * 60 * MINUTE)
    expect(load).toHaveBeenCalledTimes((4 * 60 * MINUTE) / IDLE_EVERY_MS)
  })

  it('loads at once on the first input after backing off, then at the base interval', () => {
    start()
    vi.advanceTimersByTime(20 * MINUTE)
    load.mockClear()
    page.input('pointermove', [1, 1])
    page.input('pointermove', [2, 2])
    expect(load).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(10 * SECOND)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('does not take a resting pointer or a scrolling page for a person', () => {
    start()
    page.input('pointermove', [7, 7])
    vi.advanceTimersByTime(20 * MINUTE)
    load.mockClear()
    page.input('pointermove', [7, 7])
    page.input('scroll')
    expect(load).not.toHaveBeenCalled()
  })

  it('wakes the database once for pollers of different intervals', () => {
    const at: number[] = []
    const stops = [2, 5, 15, 30, 60].map((s) => startPolling(() => at.push(Date.now()), s * SECOND, page as unknown as Document))
    vi.advanceTimersByTime(10 * MINUTE)
    at.length = 0
    vi.advanceTimersByTime(60 * MINUTE)
    expect(at).toHaveLength(10)
    expect(new Set(at).size).toBe(2)
    stops.forEach((s) => s())
  })

  it('keeps going after a load fails', async () => {
    load.mockRejectedValueOnce(new Error('down')).mockImplementationOnce(() => {
      throw new Error('down')
    })
    start()
    await vi.advanceTimersByTimeAsync(15 * SECOND)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('ends for good, also when the load itself ends it', () => {
    load.mockImplementation(() => stop())
    start()
    vi.advanceTimersByTime(MINUTE)
    page.show(false)
    page.show(true)
    page.input('keydown')
    expect(load).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('screens', () => {
  it('use setInterval only for clocks and for what does not read Postgres', () => {
    const allowed = new Set([
      'app/solana/page.tsx', // a chain read, no database
      'app/trust/approvals/auto-refresh.tsx', // a timer only over Durable Objects
    ])
    const files = execFileSync('git', ['ls-files', 'app', 'components'], { encoding: 'utf8' })
      .split('\n')
      .filter((f) => f.endsWith('.tsx') && !allowed.has(f))
    const found = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((line) => line.includes('setInterval(') && !line.includes('setInterval(() => setNow('))
        .map((line) => `${f}: ${line.trim()}`),
    )
    expect(files.length).toBeGreaterThan(50)
    expect(found).toEqual([])
  })
})
