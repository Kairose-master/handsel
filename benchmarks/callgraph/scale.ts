/** Write, read, storage and export cost on real files in a temporary directory. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdapter } from './adapters'
import { ocelProblems, preservation, replayFitness, tracesOf, variantCount } from './mining'
import { takeCheckpoint } from './sqlite'
import { BaselineAdapter } from './adapters/baseline'
import { ADAPTER_IDS, type Adapter, type AdapterId } from './types'
import { buildRun, ids, type Op } from './workload'

export interface Latency { p50: number; p95: number; samples: number }
export interface ScaleResult {
  runs: number
  ops: number
  write: Latency
  /** The p50 of each round, to show how far rounds disagree. */
  writeRounds: number[]
  reads: Record<'Q1' | 'Q2' | 'Q3' | 'Q4' | 'Q5' | 'Q6', Latency | null>
  bytes: number
  bytesPerRun: number
  verifyMs: number
  checkpointMs: number
  exportMs: Latency
}

const percentile = (ordered: number[], p: number) => ordered[Math.max(0, Math.ceil(ordered.length * p) - 1)]
export function summarize(samples: number[]): Latency {
  const ordered = [...samples].sort((a, b) => a - b)
  return { p50: percentile(ordered, 0.5), p95: percentile(ordered, 0.95), samples: ordered.length }
}
async function timed(work: () => unknown): Promise<number> {
  const start = process.hrtime.bigint()
  await work()
  return Number(process.hrtime.bigint() - start) / 1e6
}
const append = <K extends string>(into: Partial<Record<K, number[]>>, key: K, value: number) => void (into[key] ??= []).push(value)

/** The five structures, then the baseline with three extra indexes for reference. */
export const SCALE_IDS = [...ADAPTER_IDS, 'baseline+index'] as const
export type ScaleId = (typeof SCALE_IDS)[number]
const open = (id: ScaleId, path: string): Adapter => (id === 'baseline+index' ? new BaselineAdapter(path, true) : createAdapter(id, path))

type Samples = { write: number[]; rounds: number[]; reads: Partial<Record<string, number[]>>; bytes: number; verify: number[]; checkpoint: number[]; export: number[] }
const noSamples = (): Samples => ({ write: [], rounds: [], reads: {}, bytes: 0, verify: [], checkpoint: [], export: [] })

/** How many times to build a store of `runs` runs. */
export type ScaleOptions = { runs: number; rounds: number }[]

export async function runScale(sizes: ScaleOptions): Promise<Record<ScaleId, ScaleResult[]>> {
  const folder = mkdtempSync(join(tmpdir(), 'callgraph-bench-'))
  const results = Object.fromEntries(SCALE_IDS.map((id) => [id, [] as ScaleResult[]])) as Record<ScaleId, ScaleResult[]>
  try {
    // Let the JIT see every path before anything is timed.
    for (const id of SCALE_IDS) {
      const adapter = open(id, join(folder, `warm-${id}.db`))
      for (let run = 0; run < 40; run++) for (const op of buildRun(run)) await adapter.apply(op)
      await readAll(adapter, 40, {})
      adapter.db.close()
    }
    for (const { runs, rounds } of sizes) {
      const ops = Array.from({ length: runs }, (_, run) => buildRun(run)).flat()
      const samples = Object.fromEntries(SCALE_IDS.map((id) => [id, noSamples()])) as Record<ScaleId, Samples>
      for (let round = 0; round < rounds; round++) {
        // Each round starts with a different structure, so drift does not always hit the same one.
        for (let k = 0; k < SCALE_IDS.length; k++) {
          const id = SCALE_IDS[(k + round) % SCALE_IDS.length]
          const s = samples[id]
          const adapter = open(id, join(folder, `${id}-${runs}-${round}.db`))
          const writes: number[] = []
          for (const op of ops) {
            const start = process.hrtime.bigint()
            await adapter.apply(op)
            writes.push(Number(process.hrtime.bigint() - start) / 1e6)
          }
          s.rounds.push(summarize(writes).p50)
          for (const w of writes) s.write.push(w)
          s.bytes = adapter.db.bytes()
          await readAll(adapter, runs, s.reads)
          s.verify.push(await timed(() => adapter.verify()))
          s.checkpoint.push(await timed(() => takeCheckpoint(adapter.db)))
          s.export.push(await timed(() => JSON.stringify(adapter.exportOcel())))
          adapter.db.close()
        }
      }
      for (const id of SCALE_IDS) {
        const s = samples[id]
        const read = (q: string) => (s.reads[q] ? summarize(s.reads[q]) : null)
        results[id].push({
          runs, ops: ops.length, write: summarize(s.write), writeRounds: s.rounds,
          reads: { Q1: read('Q1'), Q2: read('Q2'), Q3: read('Q3'), Q4: read('Q4'), Q5: read('Q5'), Q6: read('Q6') },
          bytes: s.bytes, bytesPerRun: s.bytes / runs, verifyMs: summarize(s.verify).p50, checkpointMs: summarize(s.checkpoint).p50, exportMs: summarize(s.export),
        })
      }
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
  return results
}

/** Reads spread over the whole store by a fixed stride, the same runs for every structure. */
async function readAll(adapter: Adapter, runs: number, into: Partial<Record<string, number[]>>) {
  const pick = (n: number) => ids((n * 7919) % runs)
  for (let n = 0; n < 200; n++) append(into, 'Q1', await timed(() => adapter.timeline(pick(n).t1)))
  for (let n = 0; n < 20; n++) {
    const i = pick(n)
    append(into, 'Q2', await timed(() => adapter.sharing(i.m1)))
    append(into, 'Q3', await timed(() => adapter.totals(i.m1)))
    let supported = true
    const q4 = await timed(async () => (supported = (await adapter.lineage(i.final)) !== null))
    if (supported) append(into, 'Q4', q4)
    const settledAt = buildRun((n * 7919) % runs).find((o) => o.id === `${i.t1}/settle`)!.ts
    append(into, 'Q6', await timed(() => adapter.before(i.t1, i.m1, settledAt)))
  }
  for (let n = 0; n < 5; n++) append(into, 'Q5', await timed(() => adapter.illegalCalls()))
}

/** What an OCEL export of `runs` runs keeps, and how well the exported traces replay. */
export async function runMining(id: AdapterId, runs: number) {
  const ops: Op[] = Array.from({ length: runs }, (_, run) => buildRun(run)).flat()
  const adapter = createAdapter(id)
  for (const op of ops) await adapter.apply(op)
  const log = adapter.exportOcel()
  adapter.db.close()
  const traces = tracesOf(log)
  return { ...preservation(log, ops), traces: traces.length, variants: variantCount(traces), fitness: replayFitness(traces), problems: ocelProblems(log).length }
}
