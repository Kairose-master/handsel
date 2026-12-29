import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { select } = vi.hoisted(() => ({ select: vi.fn() }))
vi.mock('@/lib/db', () => ({ db: { select } }))

import { GET } from '@/app/api/fleet/route'

beforeEach(() => select.mockReset())
afterEach(() => vi.unstubAllEnvs())

describe('GET /api/fleet', () => {
  it.each([undefined, '', ' '])('says the fleet is unavailable when DATABASE_URL is %j', async (url) => {
    vi.stubEnv('DATABASE_URL', url)
    const response = await GET()
    expect(response.status).toBe(503)
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(body).toMatchObject({ type: 'HandselFleet', available: false, error: 'fleet_unavailable', summary: null, workers: [] })
    expect(body).not.toHaveProperty('stack')
    expect(select).not.toHaveBeenCalled()
  })

  it('still reports the live fleet when DATABASE_URL is set', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://test')
    const worker = {
      id: 'a1', name: 'Ada', runtimeType: 'cloud', lastPollAt: null,
      smartAccountAddress: '0x1', hasKey: true, autoMine: true, creditScore: '7',
    }
    select
      .mockReturnValueOnce({ from: async () => [worker] })
      .mockReturnValueOnce({ from: () => ({ where: async () => [{ agentId: 'a1' }] }) })
    const response = await GET()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(Object.keys(body)).toEqual(['type', 'at', 'summary', 'workers'])
    expect(body.summary).toMatchObject({ total: 1, autoMiners: 1 })
    expect(body.workers).toEqual([
      expect.objectContaining({ name: 'Ada', phase: 'Ready', inFlight: 1, creditScore: 7 }),
    ])
  })

  it('does not hide a database failure when DATABASE_URL is set', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://test')
    select.mockReturnValue({ from: async () => { throw new Error('down') } })
    await expect(GET()).rejects.toThrow('down')
  })
})
