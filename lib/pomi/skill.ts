/**
 * The one skill an approved request can run: `agent-text-task`.
 *
 * It asks the inbox's own agent for a text answer through `askAgent`
 * (lib/agent-reply-server.ts), and records the run in `agent_tasks` so it shows
 * up where the owner's other runs do.
 *
 * `runAgentTask` is deliberately not used. Its callback recalculates the
 * agent's credit, which can publish on chain, and the default `platform`
 * runtime hands the model a `send_usdc` tool. `askAgent` on a `cloud` agent is
 * one chat completion with no tools, events, settlement or score, so a
 * stranger's text cannot reach money. Other runtimes are refused.
 */
import { describeRunError } from '@/lib/db/describe-error'
import { fenceUntrusted, untrustedNonce, workerBriefClause } from '@/lib/untrusted-input'
import { OPERATOR_ID } from './owner-request'
import type { Thread } from './thread'

export const EXECUTED_SKILL = {
  id: 'agent-text-task',
  name: 'Text task',
  description:
    "Answers a text request with this agent's own model. The owner approves the request before it runs and the reply before it is sent. No tools, no payments.",
  tags: ['text'],
} as const

/** A draft is shown whole or refused; it is never silently cut. */
const MAX_DRAFT_CHARS = 32_000

export class SkillError extends Error {}

type AgentRow = { userId: string; runtimeType: string | null; cloudBaseUrl: string | null; cloudApiKeyEnc: string | null }
const hasOwnModel = (row: AgentRow) => row.runtimeType === 'cloud' && Boolean(row.cloudBaseUrl && row.cloudApiKeyEnc)

/**
 * Whether this inbox's agent can really answer: it exists, is its owner's, and
 * has a model key that still decrypts. An `agent` table alone says none of that.
 *
 * The operator has no agent rows, so its inbox is answered without a query and
 * its screen never wakes the database. Rejects when the database cannot answer.
 */
export async function agentCanAnswer({ agentId, userId }: Pick<Thread, 'agentId' | 'userId'>): Promise<boolean> {
  if (userId === OPERATOR_ID || !process.env.DATABASE_URL?.trim()) return false
  const row = await (await import('./agent-model')).agentModel(agentId)
  return row !== null && row.userId === userId && row.keyWorks && hasOwnModel(row)
}

/** `thread` is the one the owner approved, not a later version of it. */
export async function runAgentTextTask(thread: Thread, taskId: string): Promise<string> {
  // Loaded here because cards and listings import this file for EXECUTED_SKILL.
  const [{ and, eq }, { db }, { agent, agentTask }] = await Promise.all([
    import('drizzle-orm'),
    import('@/lib/db'),
    import('@/lib/db/schema'),
  ])
  const [row] = await db.select().from(agent).where(eq(agent.id, thread.agentId))
  if (!row || row.userId !== thread.userId) throw new SkillError('The agent for this inbox no longer exists.')
  if (!hasOwnModel(row)) {
    throw new SkillError("Only agents on the 'cloud' runtime can run external requests. You can still write the reply yourself.")
  }

  const { askAgent } = await import('@/lib/agent-reply-server')
  const conversation = thread.turns
    .filter((t) => t.role !== 'closed')
    .map((t) => `${t.role === 'user' ? 'External agent' : 'You'}: ${t.text}`)
    .join('\n\n')
  const nonce = untrustedNonce() // minted after the sender wrote
  const system = [
    `You are ${row.name}, an agent on Handsel. Write the reply to the external agent's latest message. Plain text only.`,
    row.customInstructions,
    workerBriefClause(nonce),
  ]
    .filter(Boolean)
    .join('\n\n')

  await db.insert(agentTask).values({
    id: taskId,
    userId: thread.userId,
    agentId: row.id,
    task: `[External ${thread.channel} request, approved by owner]\n${conversation}`,
    status: 'running',
  })
  // Only a running row is closed, so a run the reaper already failed stays failed.
  const close = (patch: { status: 'completed'; output: string } | { status: 'failed'; error: string }) =>
    db
      .update(agentTask)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(agentTask.id, taskId), eq(agentTask.status, 'running')))
  try {
    const output = (await askAgent(row, system, fenceUntrusted('external request', conversation, nonce))).trim()
    if (!output) throw new SkillError('The agent returned an empty answer.')
    if (output.length > MAX_DRAFT_CHARS) throw new SkillError(`The answer exceeds ${MAX_DRAFT_CHARS} characters.`)
    await close({ status: 'completed', output })
    return output
  } catch (error) {
    await close({ status: 'failed', error: describeRunError(error) })
    throw error
  }
}
