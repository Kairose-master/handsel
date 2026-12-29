/** OCEL 2.0 JSON assembly plus the process-mining measures. Token replay is implemented here, not taken from a mining library. */
import type { OcelLog } from './types'
import { relationsOf, type Op } from './workload'

export interface FlatEvent { id: string; type: string; ts: number; attributes?: Record<string, unknown>; relations: [id: string, type: string, qualifier: string][] }
type ObjectChange = { objectId: string; name: string; ts: number; value: unknown }

export function toOcel(events: FlatEvent[], changes: ObjectChange[] = []): OcelLog {
  const objects = new Map<string, OcelLog['objects'][number]>()
  const eventTypes = new Map<string, Set<string>>()
  const objectTypes = new Map<string, Set<string>>()
  const out: OcelLog['events'] = []
  for (const e of events) {
    const attributes = Object.entries(e.attributes ?? {}).map(([name, value]) => ({ name, value: String(value) }))
    const names = eventTypes.get(e.type) ?? new Set()
    eventTypes.set(e.type, names)
    for (const a of attributes) names.add(a.name)
    for (const [id, type] of e.relations) {
      if (!objects.has(id)) objects.set(id, { id, type, attributes: [] })
      if (!objectTypes.has(type)) objectTypes.set(type, new Set())
    }
    out.push({
      id: e.id, type: e.type, time: new Date(e.ts).toISOString(), attributes,
      relationships: e.relations.map(([objectId, , qualifier]) => ({ objectId, qualifier })),
    })
  }
  for (const c of changes) {
    const object = objects.get(c.objectId)
    if (!object) continue
    object.attributes.push({ name: c.name, time: new Date(c.ts).toISOString(), value: String(c.value) })
    objectTypes.get(object.type)!.add(c.name)
  }
  const types = (m: Map<string, Set<string>>) => [...m].map(([name, names]) => ({ name, attributes: [...names].map((n) => ({ name: n, type: 'string' })) }))
  return { objectTypes: types(objectTypes), eventTypes: types(eventTypes), objects: [...objects.values()], events: out }
}

/** The OCEL 2.0 JSON constraints that apply here: declared types, unique ids, ISO times, no dangling relationship. */
export function ocelProblems(log: OcelLog): string[] {
  const problems: string[] = []
  const objects = new Set(log.objects.map((o) => o.id))
  if (objects.size !== log.objects.length) problems.push('duplicate object id')
  if (new Set(log.events.map((e) => e.id)).size !== log.events.length) problems.push('duplicate event id')
  const eventTypes = new Set(log.eventTypes.map((t) => t.name))
  const objectTypes = new Set(log.objectTypes.map((t) => t.name))
  for (const o of log.objects) if (!objectTypes.has(o.type)) problems.push(`undeclared object type ${o.type}`)
  for (const e of log.events) {
    if (!eventTypes.has(e.type)) problems.push(`undeclared event type ${e.type}`)
    if (Number.isNaN(Date.parse(e.time))) problems.push(`bad time on ${e.id}`)
    for (const r of e.relationships) if (!objects.has(r.objectId)) problems.push(`${e.id} relates to unknown ${r.objectId}`)
  }
  return problems
}

/** Share of the recorded ops' events, objects and relations that survived. */
export function preservation(log: OcelLog, recorded: Op[]) {
  const ratio = (wanted: Set<string>, got: Set<string>) => [...wanted].filter((w) => got.has(w)).length / wanted.size
  const relations = recorded.flatMap((op) => relationsOf(op).map(([id, , qualifier]) => `${op.id}|${id}|${qualifier}`))
  return {
    events: ratio(new Set(recorded.map((o) => o.id)), new Set(log.events.map((e) => e.id))),
    objects: ratio(new Set(recorded.flatMap((o) => relationsOf(o).map(([id]) => id))), new Set(log.objects.map((o) => o.id))),
    relations: ratio(new Set(relations), new Set(log.events.flatMap((e) => e.relationships.map((r) => `${e.id}|${r.objectId}|${r.qualifier}`)))),
  }
}

/** One trace per task object, in time order. */
export function tracesOf(log: OcelLog): string[][] {
  const traces = new Map<string, { time: string; type: string }[]>()
  for (const e of log.events) {
    const task = e.relationships.find((r) => r.qualifier === 'task')?.objectId
    if (task) traces.set(task, [...(traces.get(task) ?? []), e])
  }
  return [...traces.values()].map((t) => t.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)).map((e) => e.type))
}
export const variantCount = (traces: string[][]) => new Set(traces.map((t) => t.join('>'))).size

type Net = Record<string, [consume: string[], produce: string[]]>
const MAIN: Net = {
  request: [['start'], ['requested']],
  approve: [['requested'], ['approved']],
  delegate: [['approved'], ['delegated']],
  subdelegate: [['delegated'], ['ready']],
  deposit: [['ready'], ['toolReady', 'workerReady']],
  'call:tool.search': [['toolReady'], ['toolOpen']],
  'return:tool.search': [['toolOpen'], ['toolDone']],
  'call:worker.write': [['workerReady'], ['workerOpen']],
  'call:terminology': [['workerOpen'], ['nested']],
  'return:terminology': [['nested'], ['workerOpen']],
  unknown: [['workerOpen'], ['workerOpen']],
  receipt: [['workerOpen', 'toolDone'], ['delivered']],
  verdict: [['delivered'], ['evaluated']],
  settle: [['evaluated'], ['end']],
}
const SIDE: Net = {
  request: [['start'], ['requested']],
  deposit: [['requested'], ['funded']],
  'call:worker.write': [['funded'], ['open']],
  receipt: [['open'], ['delivered']],
  verdict: [['delivered'], ['evaluated']],
  refund: [['evaluated'], ['refunded']],
  revoke: [['refunded'], ['end']],
}

function replay(net: Net, trace: string[]) {
  const marking = new Map([['start', 1]])
  const n = { produced: 1, consumed: 0, missing: 0, remaining: 0 }
  const take = (place: string) => {
    const have = marking.get(place) ?? 0
    if (have > 0) marking.set(place, have - 1)
    else n.missing++
    n.consumed++
  }
  for (const activity of trace) {
    // An activity the model does not know costs one missing and one remaining token.
    const [consume, produce] = net[activity] ?? [[`?${activity}`], [`!${activity}`]]
    consume.forEach(take)
    for (const place of produce) marking.set(place, (marking.get(place) ?? 0) + 1)
    n.produced += produce.length
  }
  take('end')
  for (const left of marking.values()) n.remaining += left
  return n
}
const fitnessOf = (n: ReturnType<typeof replay>) => 0.5 * (1 - n.missing / n.consumed) + 0.5 * (1 - n.remaining / n.produced)

/** Token-replay fitness over the log, each trace against whichever of the two reference nets fits it better. */
export function replayFitness(traces: string[][]): number {
  const total = { produced: 0, consumed: 0, missing: 0, remaining: 0 }
  for (const trace of traces) {
    const [a, b] = [replay(MAIN, trace), replay(SIDE, trace)]
    const best = fitnessOf(a) >= fitnessOf(b) ? a : b
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += best[key]
  }
  return fitnessOf(total)
}
