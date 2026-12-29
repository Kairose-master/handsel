/** Which skill `run` executes on this deployment. The cards, the screen and owner.ts all ask here, so they cannot disagree. */
import { RECORD_SKILL, receiptSigningKey } from './record-skill'
import { EXECUTED_SKILL } from './skill'
import type { PomiStore } from './store-types'
import { workersAi, WORKERS_AI_SKILL, type WorkersAi } from './workers-ai-skill'

export type SkillChoice =
  | { kind: 'agent'; skill: typeof EXECUTED_SKILL }
  | { kind: 'ai'; skill: typeof WORKERS_AI_SKILL; ai: WorkersAi; runs: NonNullable<PomiStore['aiRuns']> }
  | { kind: 'record'; skill: typeof RECORD_SKILL; signingKey: string }

export function chooseSkill(store: PomiStore): SkillChoice | null {
  if (store.hasAgents) return { kind: 'agent', skill: EXECUTED_SKILL }
  const ai = workersAi()
  // Without somewhere durable to count runs, the model stays off.
  if (ai && store.aiRuns) return { kind: 'ai', skill: WORKERS_AI_SKILL, ai, runs: store.aiRuns }
  const signingKey = receiptSigningKey()
  return signingKey ? { kind: 'record', skill: RECORD_SKILL, signingKey } : null
}
