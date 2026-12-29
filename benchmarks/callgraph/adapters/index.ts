import type { Adapter, AdapterId } from '../types'
import { BaselineAdapter } from './baseline'
import { DataflowAdapter } from './dataflow'
import { LedgerAdapter } from './ledger'
import { OcelAdapter } from './ocel'
import { PetriAdapter } from './petri'

const CLASSES = { baseline: BaselineAdapter, A: OcelAdapter, B: PetriAdapter, C: LedgerAdapter, D: DataflowAdapter }
export const LABELS: Record<AdapterId, string> = { baseline: '기준선 DAG', A: 'A OCEL', B: 'B 페트리넷', C: 'C 원장', D: 'D 데이터흐름' }

/** In memory unless a path is given. */
export const createAdapter = (id: AdapterId, path?: string): Adapter => new CLASSES[id](path)
