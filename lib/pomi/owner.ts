/**
 * The owner's side: the only code that can start a run or release a reply.
 * Every function takes the signed-in user's id and acts on that user's threads;
 * the operator token is such a user (owner-request.ts).
 */
import { randomBytes } from 'node:crypto'
import { describeRunError } from '@/lib/db/describe-error'
import { OPERATOR_ID } from './owner-request'
import { runRecordSkill } from './record-skill'
import { runAgentTextTask } from './skill'
import { chooseSkill } from './skill-choice'
import { pomiStore } from './storage'
import type { Inbox, PomiStore } from './store-types'
import { acceptText, approveReply, approveRun, finishRun, reject, visibleText, type Refusal, type RunOutcome, type Thread } from './thread'
import { allocationDay, dailyRunLimit, runWorkersAi, workersAiMessages, type ChatMessage } from './workers-ai-skill'

export type OwnerDeps = { store: PomiStore; runSkill: typeof runAgentTextTask; now: () => number }

export const OWNER_ACTIONS = ['run', 'reply', 'reject', 'block'] as const
export type OwnerAction = {
  action: (typeof OWNER_ACTIONS)[number]
  /** Required by `run` and `reply`: the revision the owner was shown. */
  revision?: number
  /** `reply` only: the owner's own text, sent instead of the draft. */
  text?: string
}
export type OwnerResult =
  | { ok: true; thread: Thread }
  /** `daily_limit` and `too_long` come from `workers-ai-reply` only. */
  | { ok: false; code: Refusal | 'not_found' | 'invalid_request' | 'run_unavailable' | 'daily_limit' | 'too_long' }


/**
 * Runs a day this user may use up. The count is shared and pays from the
 * operator's allocation, so signed-up accounts stop at half of it.
 */
const aiRunLimit = (userId: string) => (userId === OPERATOR_ID ? dailyRunLimit() : Math.floor(dailyRunLimit() / 2))

async function recordPomiCallGraph(threadId: string, eventType: string, actorId: string, payload: Record<string, unknown>) {
  try {
    const [{ emitCallGraphEvent }, { hashCanonical }] = await Promise.all([
      import('@/lib/callgraph/writer'),
      import('@/lib/trust/envelope'),
    ])
    await emitCallGraphEvent({
      taskId: threadId,
      eventType,
      actorId,
      payloadHash: hashCanonical(payload),
      ifcLabel: 'user_approved',
      metadata: payload,
    })
  } catch {
    // Optional telemetry: never break an owner decision if trust storage is absent.
  }
}

export async function ownerAct(userId: string, threadId: string, input: OwnerAction, overrides: Partial<OwnerDeps> = {}): Promise<OwnerResult> {
  const deps: OwnerDeps = { store: await pomiStore(), runSkill: runAgentTextTask, now: Date.now, ...overrides }
  const { store } = deps
  const thread = await store.get(threadId)
  if (!thread || thread.userId !== userId) return { ok: false, code: 'not_found' }
  const { revision } = input

  if (input.action === 'run') {
    if (revision === undefined) return { ok: false, code: 'invalid_request' }
    // Every refusal below leaves the thread as it is, draft included, so the
    // owner can still answer this same revision.
    const choice = await chooseSkill(store, thread)
    if (!choice) return { ok: false, code: 'run_unavailable' }
    const taskId = `task-${randomBytes(8).toString('hex')}`
    let messages: ChatMessage[] = []
    if (choice.kind === 'ai') {
      // A click that would be refused anyway must not use up one of today's runs.
      const possible = approveRun(thread, { revision, taskId }, deps.now())
      if (!possible.ok) return possible
      const prompt = workersAiMessages(thread)
      if (!prompt) return { ok: false, code: 'too_long' }
      if (!(await choice.runs.reserve(allocationDay(deps.now()), aiRunLimit(userId)))) return { ok: false, code: 'daily_limit' }
      messages = prompt
    }
    const approved = await store.update(threadId, (t) => approveRun(t, { revision, taskId }, deps.now()))
    if (!approved) return { ok: false, code: 'not_found' }
    if (!approved.ok) return approved
    let outcome: RunOutcome
    try {
      if (choice.kind === 'record') outcome = runRecordSkill(approved.thread, taskId, choice.signingKey, deps.now())
      else if (choice.kind === 'ai') outcome = { output: await runWorkersAi(choice.ai, messages) }
      else outcome = { output: visibleText(await deps.runSkill(approved.thread, taskId)) }
    } catch (error) {
      outcome = { error: describeRunError(error) }
    }
    const finished = await store.update(threadId, (t) => finishRun(t, taskId, outcome, deps.now()))
    if (finished?.ok) await recordPomiCallGraph(threadId, 'pomi.run', userId, { taskId, skill: choice.skill.id, revision, ok: !('error' in outcome) })
    return finished?.ok ? { ok: true, thread: finished.thread } : { ok: false, code: 'not_found' }
  }

  if (input.action === 'reply') {
    let text: string | undefined
    if (input.text !== undefined) {
      const own = acceptText(input.text)
      if (!own) return { ok: false, code: 'no_text' }
      text = own
    }
    if (revision === undefined) return { ok: false, code: 'invalid_request' }
    const sent = await store.update(threadId, (t) => approveReply(t, { revision, text }, deps.now()))
    if (!sent) return { ok: false, code: 'not_found' }
    if (sent.ok) await recordPomiCallGraph(threadId, 'pomi.reply', userId, { revision, state: sent.thread.state })
    return sent.ok ? { ok: true, thread: sent.thread } : sent
  }

  if (input.action === 'block') await store.block(thread.slug, thread.caller)
  const closed = await store.update(threadId, (t) => reject(t, deps.now()))
  if (!closed) return { ok: false, code: 'not_found' }
  if (closed.ok) { await recordPomiCallGraph(threadId, input.action === 'block' ? 'pomi.block' : 'pomi.reject', userId, { state: closed.thread.state }); return { ok: true, thread: closed.thread } }
  // Blocking still counts when the thread was already over.
  return input.action === 'block' ? { ok: true, thread } : closed
}

/**
 * `skills` is what `run` would execute for each agent; null where it cannot.
 * `skill` is the same for the most recent thread, or else the first inbox.
 * `ai` is today's use of `workers-ai-reply`, when any agent would use it.
 */
export async function ownerOverview(userId: string) {
  const store = await pomiStore()
  const [inboxes, threads] = await Promise.all([store.inboxesOf(userId), store.listFor(userId)])
  const agentIds = [...new Set([...threads, ...inboxes].map((t) => t.agentId))]
  // The operator can be shown what would run before it has any inbox.
  if (agentIds.length === 0) agentIds.push('')
  const choices = await Promise.all(agentIds.map((agentId) => chooseSkill(store, { agentId, userId })))
  const counted = choices.find((c) => c?.kind === 'ai')
  const ai = counted?.kind === 'ai' ? { usedToday: await counted.runs.used(allocationDay(Date.now())), dailyLimit: aiRunLimit(userId) } : null
  const skills = Object.fromEntries(agentIds.flatMap((id, i) => (id ? [[id, choices[i]?.skill ?? null]] : [])))
  return { inboxes, threads, skill: choices[0]?.skill ?? null, skills, ai }
}

const SLUG = /^[a-z0-9][a-z0-9_-]{2,63}$/

/**
 * Opt an agent in or out.
 *
 * A signed-up user's agent must be theirs in the `agent` table, and `profile`
 * is ignored. The operator has no agents there: where inboxes are kept outside
 * Postgres it names the agent in `profile`, and no database is involved.
 */
export async function setInboxReachable(
  userId: string,
  agentId: string,
  reachable: boolean,
  profile: { slug?: unknown; name?: unknown; description?: unknown } = {},
): Promise<Inbox | 'not_found' | 'invalid_request' | 'slug_conflict'> {
  const store = await pomiStore()
  const input = { agentId, userId, newSlug: `handsel_${randomBytes(6).toString('hex')}`, reachable }
  if (store.hasAgents || userId !== OPERATOR_ID) {
    // Closing one's own inbox must work with the database down or the agent deleted.
    if (!store.hasAgents && !reachable && (await store.inboxesOf(userId)).some((i) => i.agentId === agentId)) {
      return (await store.setReachable(input)) ?? 'slug_conflict'
    }
    if (!process.env.DATABASE_URL?.trim()) return 'not_found'
    const [{ eq }, { db }, { agent }] = await Promise.all([import('drizzle-orm'), import('@/lib/db'), import('@/lib/db/schema')])
    const [row] = await db.select({ userId: agent.userId, name: agent.name, description: agent.description }).from(agent).where(eq(agent.id, agentId))
    if (!row || row.userId !== userId) return 'not_found'
    return (await store.setReachable({ ...input, agentName: row.name, description: row.description ?? '' })) ?? 'slug_conflict'
  }

  const slug = profile.slug === undefined ? undefined : typeof profile.slug === 'string' && SLUG.test(profile.slug) ? profile.slug : null
  const agentName = profile.name === undefined ? undefined : acceptText(profile.name)
  const description = profile.description === undefined ? undefined : acceptText(profile.description)
  if (!/^[\w.:-]{1,128}$/.test(agentId) || slug === null || agentName === null || description === null || (agentName?.length ?? 0) > 120) {
    return 'invalid_request'
  }
  return (await store.setReachable({ ...input, slug, agentName, description })) ?? 'slug_conflict'
}
