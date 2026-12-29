/**
 * Run everything and print the tables docs/callgraph-structure-benchmark.md quotes.
 *
 *   node_modules/.bin/tsx benchmarks/callgraph/run.ts [--quick | --thorough] [--no-save]
 *
 * Synthetic data in temporary SQLite files. No network, chain, Postgres or funds.
 */
import { writeFileSync } from 'node:fs'
import { cpus, loadavg, release, totalmem } from 'node:os'
import { fileURLToPath } from 'node:url'
import { LABELS } from './adapters'
import { runMining, runScale, SCALE_IDS, type Latency, type ScaleId } from './scale'
import { ATTACK_IDS, QUERY_IDS, runAttack, runCompatibility, runQueries, tamperMatrix, type Grade, type Verdict } from './scenarios'
import { Database } from './sqlite'
import { trustModuleVerdicts, type ModuleVerdict } from './trust-modules'
import { ADAPTER_IDS, TAMPER_IDS, type AdapterId } from './types'
import { buildRun } from './workload'

async function main() {
  const started = Date.now()
  const quick = process.argv.includes('--quick')
  const perAdapter = async <T>(work: (id: AdapterId) => Promise<T>) => {
    const out = {} as Record<AdapterId, T>
    for (const id of ADAPTER_IDS) out[id] = await work(id)
    return out
  }

  const MINING_RUNS = 100
  const scaleOptions = quick ? [{ runs: 20, rounds: 1 }] : [{ runs: 100, rounds: 3 }, { runs: 1000, rounds: process.argv.includes('--thorough') ? 3 : 1 }]
  const probe = new Database()
  const environment = {
    measuredAt: new Date().toISOString(), cpu: cpus()[0].model, cores: cpus().length, memoryGiB: totalmem() / 2 ** 30, os: `${process.platform} ${release()} ${process.arch}`,
    node: process.version, sqlite: probe.get<{ v: string }>('SELECT sqlite_version() AS v')!.v, loadAverage1m: loadavg()[0], opsPerRun: [0, 1, 2, 3].map((v) => buildRun(0, v).length), scale: scaleOptions,
  }
  probe.close()

  const attacks = await perAdapter(async (id) => {
    const out = {} as Record<(typeof ATTACK_IDS)[number], Awaited<ReturnType<typeof runAttack>>>
    for (const n of ATTACK_IDS) out[n] = await runAttack(id, n)
    return out
  })
  const trustModules = await trustModuleVerdicts()
  const tampering = await perAdapter(tamperMatrix)
  const queries = await perAdapter(runQueries)
  const compatibility = await perAdapter(runCompatibility)
  const mining = await perAdapter((id) => runMining(id, MINING_RUNS))
  const scale = await runScale(scaleOptions)
  const seconds = (Date.now() - started) / 1000

  // ── tables ─────────────────────────────────────────────────────────────────

  const row = (cells: (string | number)[]) => `| ${cells.join(' | ')} |`
  const table = (title: string, head: string[], rows: (string | number)[][]) => console.log(`\n### ${title}\n\n${row(head)}\n${row(head.map(() => '---'))}\n${rows.map(row).join('\n')}`)
  const names = ADAPTER_IDS.map((id) => LABELS[id])
  const ms = (n: number) => (n < 1 ? n.toFixed(3) : n.toFixed(2))
  const pair = (l: Latency | null) => (l ? `${ms(l.p50)} / ${ms(l.p95)}` : '지원 안 함')
  const percent = (n: number) => `${(n * 100).toFixed(1)}%`
  const VERDICT: Record<Verdict | ModuleVerdict, string> = { blocked: '차단', partial: '일부만 차단', passed: '통과됨', inexpressible: '표현 불가', 'no-check': '검사 없음' }
  const GRADE: Record<Grade, string> = { full: '정답', annotation: '주석으로만 정답', partial: '일부 틀림', none: '답 못함' }

  console.log(`측정 ${environment.measuredAt} · ${environment.cpu} · ${environment.os} · Node ${environment.node} · SQLite ${environment.sqlite} · 총 ${seconds.toFixed(1)}초`)
  for (const [n, { runs }] of scaleOptions.entries()) {
    const at = (id: ScaleId) => scale[id][n]
    table(`규모 ${runs}회 (작업 ${runs * 2}개, 기록 ${at('baseline').ops}건, ms)`, ['항목', ...names, '참고: 기준선+인덱스'], [
      ['쓰기 1건 p50 / p95', ...SCALE_IDS.map((id) => pair(at(id).write))],
      ['라운드별 쓰기 p50', ...SCALE_IDS.map((id) => at(id).writeRounds.map(ms).join(', '))],
      ...QUERY_IDS.map((q) => [`${q} 읽기 p50 / p95`, ...SCALE_IDS.map((id) => pair(at(id).reads[q]))]),
      ['저장 크기 (bytes)', ...SCALE_IDS.map((id) => at(id).bytes.toLocaleString('en-US'))],
      ['실행 1회당 bytes', ...SCALE_IDS.map((id) => Math.round(at(id).bytesPerRun).toLocaleString('en-US'))],
      ['전체 자체 검증 (중앙값)', ...SCALE_IDS.map((id) => ms(at(id).verifyMs))],
      ['외부 체크포인트 생성 (중앙값)', ...SCALE_IDS.map((id) => ms(at(id).checkpointMs))],
      ['OCEL 내보내기 (중앙값)', ...SCALE_IDS.map((id) => ms(at(id).exportMs.p50))],
    ])
  }
  table('N 공격 차단', ['공격', ...names, '참고: lib/trust'], [
    ...ATTACK_IDS.map((n) => [n, ...ADAPTER_IDS.map((id) => VERDICT[attacks[id][n].verdict]), VERDICT[trustModules[n]]]),
    ['완전 차단 수', ...ADAPTER_IDS.map((id) => ATTACK_IDS.filter((n) => attacks[id][n].verdict === 'blocked').length), ATTACK_IDS.filter((n) => trustModules[n] === 'blocked').length],
  ])
  const seen = (found: boolean) => (found ? '탐지' : '놓침')
  table('M 변조 탐지 (자체 / 외부 체크포인트)', ['변조', ...names], TAMPER_IDS.map((m) => [m, ...ADAPTER_IDS.map((id) => {
    const r = tampering[id][m]
    if (!r) return '표현 불가'
    return m === 'M7' ? (r.native || r.external ? '오탐' : '오탐 없음') : `${seen(r.native)} / ${seen(r.external)}`
  })]))
  table('Q1-Q6 정답 여부', ['질의', ...names], QUERY_IDS.map((q) => [q, ...ADAPTER_IDS.map((id) => {
    const { grade, wrong } = queries[id][q]
    return grade === 'partial' ? `${GRADE[grade]} (${wrong.join(', ')})` : GRADE[grade]
  })]))
  table('Q7 GET /api/callgraph/:taskId 호환', ['항목', ...names], [
    ['이벤트 필드 값 일치', ...ADAPTER_IDS.map((id) => percent(compatibility[id].fieldsEqual))],
    ['eventHash 일치', ...ADAPTER_IDS.map((id) => percent(compatibility[id].hashesEqual))],
    ['hyperedge 필드 보유', ...ADAPTER_IDS.map((id) => percent(compatibility[id].hyperedgeFields))],
    ['지어내야 하는 이벤트 필드', ...ADAPTER_IDS.map((id) => compatibility[id].invented.join(', ') || '없음')],
    ['지어낸 값으로 형태와 무결성 검사 통과', ...ADAPTER_IDS.map((id) => (compatibility[id].shimValid ? '예' : '아니오'))],
    ['호환', ...ADAPTER_IDS.map((id) => (compatibility[id].compatible ? '예' : '아니오'))],
  ])
  table(`Q8 OCEL 2.0 내보내기 (${MINING_RUNS}회)`, ['항목', ...names], [
    ['이벤트 보존', ...ADAPTER_IDS.map((id) => percent(mining[id].events))],
    ['객체 보존', ...ADAPTER_IDS.map((id) => percent(mining[id].objects))],
    ['관계 보존', ...ADAPTER_IDS.map((id) => percent(mining[id].relations))],
    ['트레이스 / 변형 수', ...ADAPTER_IDS.map((id) => `${mining[id].traces} / ${mining[id].variants}`)],
    ['재생 적합도', ...ADAPTER_IDS.map((id) => mining[id].fitness.toFixed(3))],
    ['형식 오류', ...ADAPTER_IDS.map((id) => mining[id].problems)],
  ])

  if (!quick && !process.argv.includes('--no-save')) {
    const file = fileURLToPath(new URL('results.json', import.meta.url))
    writeFileSync(file, `${JSON.stringify({ environment, seconds, attacks, trustModules, tampering, queries, compatibility, mining, scale }, null, 2)}\n`)
    console.log(`\n저장: ${file}`)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
