import type { TaintLabel } from '@/lib/trust/ifc'
import type { Database } from './sqlite'
import type { Op } from './workload'

/** The structure's own rule refused the op. Anything else thrown is a bug. */
export class RuleViolation extends Error {
  override readonly name = 'RuleViolation'
}

/** `duplicate`: recognised as already recorded, nothing written. `inexpressible`: there is nowhere to put it. */
export type ApplyResult = 'accepted' | 'duplicate' | 'inexpressible'
export type Attempt = ApplyResult | 'blocked'

/** `annotation`: the answer rests on free-form fields no rule or check of the structure covers. */
export interface Answer<T> {
  value: T
  basis: 'native' | 'annotation'
}

export interface Timeline { timeline: { ts: number; type: string; actor: string }[]; state: string | null }
export interface Sharing { tasks: string[]; events: string[] }
export interface Totals { settled: number; refunded: number }
export interface Snapshot { phase: string | null; held: number | null; mandates: string[] | null }

export interface OcelLog {
  objectTypes: { name: string; attributes: { name: string; type: string }[] }[]
  eventTypes: { name: string; attributes: { name: string; type: string }[] }[]
  objects: { id: string; type: string; attributes: { name: string; time: string; value: string }[] }[]
  events: { id: string; type: string; time: string; attributes: { name: string; value: string }[]; relationships: { objectId: string; qualifier: string }[] }[]
}

/** What a structure can supply towards GET /api/callgraph/:taskId. A missing key is a field it does not hold. */
export interface Projection {
  events: {
    opId: string
    eventType: string
    actorId: string
    createdAt: number
    parentIds?: string[]
    payload?: unknown
    receiptId?: string | null
    ifcLabel?: TaintLabel
  }[]
  hyperedge: Partial<Record<'requesterId' | 'workerId' | 'evaluatorId' | 'bountyMicroUsdc' | 'status', string | number>> | null
}

export const TAMPER_IDS = ['M1a', 'M1b', 'M2a', 'M2b', 'M3a', 'M3b', 'M4', 'M5', 'M6a', 'M6b', 'M7'] as const
export type TamperId = (typeof TAMPER_IDS)[number]

export type Concept = 'approval' | 'delegation' | 'receipt' | 'intent' | 'readers' | 'payee' | 'escrow'

export interface Adapter {
  readonly id: AdapterId
  readonly db: Database
  /** What the structure has a typed place for, annotations excluded. */
  readonly concepts: ReadonlySet<Concept>
  apply(op: Op): Promise<ApplyResult>
  /** Both ops read before either writes. */
  race(a: Op, b: Op): Promise<[Attempt, Attempt]>
  /** Problems the structure finds by itself; empty means it looks sound. */
  verify(): Promise<string[]>
  /** Edit storage behind the structure's back (run 0). False when there is no such field. */
  tamper(id: TamperId): boolean

  timeline(taskId: string): Promise<Answer<Timeline>>
  sharing(root: string): Promise<Answer<Sharing>>
  totals(root: string): Promise<Answer<Totals> | null>
  lineage(dataId: string): Promise<Answer<string[]> | null>
  illegalCalls(): Promise<Answer<string[]> | null>
  before(taskId: string, root: string, ts: number): Promise<Answer<Snapshot>>
  /** Null: this structure is what the API serves today, so the route itself is called. */
  project(taskId: string): Projection | null
  exportOcel(): OcelLog
}

export const ADAPTER_IDS = ['baseline', 'A', 'B', 'C', 'D'] as const
export type AdapterId = (typeof ADAPTER_IDS)[number]
