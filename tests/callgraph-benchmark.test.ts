/**
 * The call-graph benchmark, minus the clock: what each structure blocks,
 * notices and can answer. Latency is measured by benchmarks/callgraph/run.ts
 * and asserted nowhere, because it depends on the machine.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => {
  throw new Error('the benchmark must never load the database client')
})

import { createAdapter } from '@/benchmarks/callgraph/adapters'
import { BaselineAdapter } from '@/benchmarks/callgraph/adapters/baseline'
import { replayFitness } from '@/benchmarks/callgraph/mining'
import { runMining, summarize } from '@/benchmarks/callgraph/scale'
import { ATTACK_IDS, load, QUERY_IDS, RUN, runAttack, runCompatibility, runQueries, tamperMatrix } from '@/benchmarks/callgraph/scenarios'
import { matchesCheckpoint, takeCheckpoint } from '@/benchmarks/callgraph/sqlite'
import { trustModuleVerdicts } from '@/benchmarks/callgraph/trust-modules'
import { ADAPTER_IDS, TAMPER_IDS, type AdapterId } from '@/benchmarks/callgraph/types'
import { activityOf, buildRun, ids, MAIN_AMOUNT, oracle, receiptFor, SIDE_AMOUNT } from '@/benchmarks/callgraph/workload'

/** One letter per scenario, in order, so a changed cell shows up as a changed letter. */
const letters = (values: string[]) => values.map((v) => v[0]).join('')

describe('workload', () => {
  it('repeats exactly, signatures included', () => {
    expect(buildRun(3)).toEqual(buildRun(3))
    const receipt = RUN.find((o) => o.kind === 'receipt')!
    expect(receiptFor(receipt)).toEqual(receiptFor(receipt))
  })

  it('covers the scenario: reentry inside an open call, a lost answer, a payout and a full refund', () => {
    const { t1, t2, m1 } = ids(0)
    expect(RUN.filter((o) => o.taskId === t1).map(activityOf)).toEqual([
      'request', 'approve', 'delegate', 'subdelegate', 'deposit', 'call:tool.search', 'call:worker.write', 'return:tool.search',
      'call:terminology', 'return:terminology', 'unknown', 'receipt', 'verdict', 'settle',
    ])
    expect(RUN.filter((o) => o.taskId === t2).map(activityOf)).toEqual(['request', 'deposit', 'call:worker.write', 'receipt', 'verdict', 'refund', 'revoke'])
    expect(oracle(RUN).totals(m1)).toEqual({ settled: MAIN_AMOUNT, refunded: SIDE_AMOUNT })
  })
})

describe.each(ADAPTER_IDS)('structure %s', (id) => {
  it('accepts every legitimate op of every variant and stays sound', async () => {
    const adapter = createAdapter(id)
    for (let run = 0; run < 4; run++) await load(adapter, buildRun(run))
    expect(await adapter.verify()).toEqual([])
    adapter.db.close()
  })

  it('leaves nothing behind when it refuses', async () => {
    const adapter = createAdapter(id)
    await load(adapter)
    const checkpoint = takeCheckpoint(adapter.db)
    // Paying the same escrow a second time, to someone else.
    const again = { ...RUN.find((o) => o.kind === 'settle')!, id: 'again', payee: 'mallory' }
    const refused = await adapter.apply(again).then(() => false, () => true)
    expect(refused).toBe(id !== 'A' && id !== 'D')
    expect(matchesCheckpoint(adapter.db, checkpoint)).toBe(refused)
    adapter.db.close()
  })
})

describe('attacks', () => {
  const EXPECTED: Record<AdapterId, string[]> = {
    baseline: ['inexpressible', 'inexpressible', 'partial', 'inexpressible', 'inexpressible', 'inexpressible', 'blocked', 'blocked', 'inexpressible', 'partial'],
    A: Array(10).fill('passed'),
    B: ['blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'inexpressible', 'blocked', 'blocked', 'blocked', 'blocked'],
    C: ['inexpressible', 'inexpressible', 'blocked', 'blocked', 'inexpressible', 'inexpressible', 'passed', 'blocked', 'inexpressible', 'blocked'],
    D: ['blocked', 'blocked', 'blocked', 'inexpressible', 'blocked', 'blocked', 'blocked', 'inexpressible', 'blocked', 'inexpressible'],
  }
  it.each(ADAPTER_IDS)('%s', async (id) => {
    const verdicts: string[] = []
    for (const attack of ATTACK_IDS) {
      const { verdict, attempts } = await runAttack(id, attack)
      verdicts.push(verdict)
      // In a race the loser is refused and the winner is not.
      if (attempts[0].length === 2 && verdict === 'blocked') expect([...attempts[0]].sort()).toEqual(['accepted', 'blocked'])
    }
    expect(verdicts).toEqual(EXPECTED[id])
  })

  it('existing lib/trust checks, for reference', async () => {
    expect(await trustModuleVerdicts()).toEqual({
      N1: 'blocked', N2: 'blocked', N3: 'blocked', N4: 'passed', N5: 'blocked', N6: 'no-check', N7: 'blocked', N8: 'no-check', N9: 'blocked', N10: 'blocked',
    })
  })
})

describe('tampering', () => {
  // In TAMPER_IDS order: found, missed, x = no such field. M7 is the untouched control.
  const NATIVE: Record<AdapterId, string> = {
    baseline: 'fmmmffmmffm',
    A: 'mmxxfmmmmmm',
    B: 'ffmmffmffxm',
    C: 'mfmmmfmfmxm',
    D: 'fmmxffmfffm',
  }
  it.each(ADAPTER_IDS)('%s', async (id) => {
    const matrix = await tamperMatrix(id)
    expect(letters(TAMPER_IDS.map((t) => (matrix[t] ? (matrix[t].native ? 'found' : 'missed') : 'x')))).toBe(NATIVE[id])
    for (const t of TAMPER_IDS) if (matrix[t]) expect(matrix[t].external, t).toBe(t !== 'M7')
  })

  it('does not trust a checkpoint that was edited to fit', async () => {
    const adapter = createAdapter('baseline')
    await load(adapter)
    const honest = takeCheckpoint(adapter.db)
    adapter.tamper('M4')
    const { digest, rows } = takeCheckpoint(adapter.db)
    expect(matchesCheckpoint(adapter.db, { digest, rows, signature: honest.signature })).toBe(false)
    adapter.db.close()
  })
})

describe('queries', () => {
  const GRADES: Record<AdapterId, string[]> = {
    baseline: ['full', 'annotation', 'annotation', 'annotation', 'annotation', 'annotation'],
    A: ['full', 'full', 'full', 'full', 'full', 'full'],
    B: ['full', 'full', 'full', 'none', 'full', 'full'],
    C: ['full', 'partial', 'full', 'none', 'partial', 'partial'],
    D: ['full', 'full', 'annotation', 'full', 'full', 'partial'],
  }
  it.each(ADAPTER_IDS)('%s', async (id) => {
    const answers = await runQueries(id)
    expect(QUERY_IDS.map((q) => answers[q].grade)).toEqual(GRADES[id])
  })

  it('extra indexes do not change a baseline answer', async () => {
    const [plain, indexed] = [new BaselineAdapter(), new BaselineAdapter(':memory:', true)]
    const { t1, m1, final } = ids(1)
    for (const adapter of [plain, indexed]) for (let run = 0; run < 4; run++) await load(adapter, buildRun(run))
    const ask = async (a: BaselineAdapter) => [await a.sharing(m1), await a.totals(m1), await a.lineage(final), await a.before(t1, m1, Infinity), (await a.callRoute(t1)).body]
    expect(await ask(indexed)).toEqual(await ask(plain))
    plain.db.close()
    indexed.db.close()
  })
})

describe('GET /api/callgraph/:taskId', () => {
  it('is served by the real route over the baseline, even with DATABASE_URL set', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://must-not-be-used.invalid')
    const adapter = new BaselineAdapter()
    await load(adapter)
    const { status, body } = await adapter.callRoute(ids(0).t1)
    expect(status).toBe(200)
    expect(Object.keys(body)).toEqual(['taskId', 'events', 'integrity', 'hyperedge'])
    expect(body.events).toHaveLength(14)
    expect(body.integrity).toEqual({ valid: true, errors: [] })
    expect(body.hyperedge.status).toBe('completed')
    expect(process.env.DATABASE_URL).toBe('postgres://must-not-be-used.invalid')
    vi.unstubAllEnvs()
    adapter.db.close()
  })

  it('no candidate can reproduce it from what it stores', async () => {
    for (const id of ADAPTER_IDS) {
      const result = await runCompatibility(id)
      expect(result.compatible, id).toBe(id === 'baseline')
      if (id !== 'baseline') expect(result, id).toMatchObject({ hashesEqual: 0, shimValid: true })
    }
  })
})

describe('process mining', () => {
  it('exports valid OCEL and keeps what the structure stored', async () => {
    const mined = Object.fromEntries(await Promise.all(ADAPTER_IDS.map(async (id) => [id, await runMining(id, 8)] as const)))
    for (const id of ADAPTER_IDS) expect(mined[id], id).toMatchObject({ events: 1, traces: 16, variants: 5, fitness: 1, problems: 0 })
    for (const id of ['baseline', 'A']) expect(mined[id], id).toMatchObject({ objects: 1, relations: 1 })
    for (const id of ['B', 'C', 'D']) expect(mined[id].relations, id).toBeLessThan(1)
  })

  it('fitness drops for a trace that breaks the process', () => {
    const good = RUN.filter((o) => o.taskId === ids(0).t2).map(activityOf)
    expect(replayFitness([good])).toBe(1)
    expect(replayFitness([good.filter((a) => a !== 'verdict')])).toBeLessThan(1)
  })
})

it('percentiles use the nearest rank', () => {
  expect(summarize(Array.from({ length: 100 }, (_, i) => 100 - i))).toEqual({ p50: 50, p95: 95, samples: 100 })
})
