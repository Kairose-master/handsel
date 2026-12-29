/** Which skill `run` executes on this deployment. The cards, the screen and owner.ts all ask here, so they cannot disagree. */
import { describeError } from '@/lib/db/describe-error'
import { RECORD_SKILL, receiptSigningKey } from './record-skill'
import { agentCanAnswer, EXECUTED_SKILL } from './skill'
import type { PomiStore } from './store-types'
import type { Thread } from './thread'
import { workersAi, WORKERS_AI_SKILL, type WorkersAi } from './workers-ai-skill'

export type SkillChoice =
  | { kind: 'agent'; skill: typeof EXECUTED_SKILL }
  | { kind: 'ai'; skill: typeof WORKERS_AI_SKILL; ai: WorkersAi; runs: NonNullable<PomiStore['aiRuns']> }
  | { kind: 'record'; skill: typeof RECORD_SKILL; signingKey: string }

/** For one inbox, since its agent may or may not have a model of its own. Null where nothing can run. */
export async function chooseSkill(store: PomiStore, inbox: Pick<Thread, 'agentId' | 'userId'>): Promise<SkillChoice | null> {
  try {
    if (await agentCanAnswer(inbox)) return { kind: 'agent', skill: EXECUTED_SKILL }
  } catch (error) {
    // Unknown is not "no": the owner chose their own model, so another one must
    // not get the request just because the database was away for a moment.
    console.error('[pomi] cannot tell whether the agent has a model:', describeError(error))
    return null
  }
  const ai = workersAi()
  // Without somewhere durable to count runs, the model stays off.
  if (ai && store.aiRuns) return { kind: 'ai', skill: WORKERS_AI_SKILL, ai, runs: store.aiRuns }
  const signingKey = receiptSigningKey()
  return signingKey ? { kind: 'record', skill: RECORD_SKILL, signingKey } : null
}
