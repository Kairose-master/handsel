/**
 * The owner's side: the only code that can start a run or release a reply.
 * Every function takes the signed-in user's id and acts on that user's threads;
 * the operator token is such a user (owner-request.ts).
 */
import { randomBytes } from 'node:crypto'
import { OPERATOR_ID } from './owner-request'
import { RECORD_SKILL, receiptSigningKey, runRecordSkill } from './record-skill'
import { EXECUTED_SKILL, runAgentTextTask } from './skill'
import { pomiStore } from './storage'
import type { Inbox, PomiStore } from './store-types'
import { acceptText, approveReply, approveRun, finishRun, reject, visibleText, type Refusal, type RunOutcome, type Thread } from './thread'

export type OwnerDeps = { store: PomiStore; runSkill: typeof runAgentTextTask; now: () => number }

export const OWNER_ACTIONS = ['run', 'reply', 'reject', 'block'] as const
export type OwnerAction = {
  action: (typeof OWNER_ACTIONS)[number]
  /** Required by `run` and `reply`: the revision the owner was shown. */
  revision?: number
  /** `reply` only: the owner's own text, sent instead of the draft. */
  text?: string
}
export type OwnerResult = { ok: true; thread: Thread } | { ok: false; code: Refusal | 'not_found' | 'invalid_request' | 'run_unavailable' }

export async function ownerAct(userId: string, threadId: string, input: OwnerAction, overrides: Partial<OwnerDeps> = {}): Promise<OwnerResult> {
  const deps: OwnerDeps = { store: await pomiStore(), runSkill: runAgentTextTask, now: Date.now, ...overrides }
  const { store } = deps
  const thread = await store.get(threadId)
  if (!thread || thread.userId !== userId) return { ok: false, code: 'not_found' }
  const { revision } = input

  if (input.action === 'run') {
    if (revision === undefined) return { ok: false, code: 'invalid_request' }
    // Without the agent's row and model key only `record-request` can run, and
    // without a signing key nothing can. The thread then stays as it is, so the
    // owner can still answer this same revision.
    const signingKey = store.hasAgents ? null : receiptSigningKey()
    if (!store.hasAgents && !signingKey) return { ok: false, code: 'run_unavailable' }
    const taskId = `task-${randomBytes(8).toString('hex')}`
    const approved = await store.update(threadId, (t) => approveRun(t, { revision, taskId }, deps.now()))
    if (!approved) return { ok: false, code: 'not_found' }
    if (!approved.ok) return approved
    let outcome: RunOutcome
    try {
      outcome = signingKey
        ? runRecordSkill(approved.thread, taskId, signingKey, deps.now())
        : { output: visibleText(await deps.runSkill(approved.thread, taskId)) }
    } catch (error) {
      outcome = { error: error instanceof Error ? error.message : String(error) }
    }
    const finished = await store.update(threadId, (t) => finishRun(t, taskId, outcome, deps.now()))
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
    return sent.ok ? { ok: true, thread: sent.thread } : sent
  }

  if (input.action === 'block') await store.block(thread.slug, thread.caller)
  const closed = await store.update(threadId, (t) => reject(t, deps.now()))
  if (!closed) return { ok: false, code: 'not_found' }
  if (closed.ok) return { ok: true, thread: closed.thread }
  // Blocking still counts when the thread was already over.
  return input.action === 'block' ? { ok: true, thread } : closed
}

/** `skill` is what `run` would execute; null where it cannot. */
export async function ownerOverview(userId: string) {
  const store = await pomiStore()
  const [inboxes, threads] = await Promise.all([store.inboxesOf(userId), store.listFor(userId)])
  return { inboxes, threads, skill: store.hasAgents ? EXECUTED_SKILL : receiptSigningKey() ? RECORD_SKILL : null }
}

const SLUG = /^[a-z0-9][a-z0-9_-]{2,63}$/

/**
 * Opt an agent in or out.
 *
 * With an `agent` table the agent must be this user's, and `profile` is
 * ignored. Without one there is nothing to check an agent against, so only the
 * operator may create an inbox, and names the agent in `profile`.
 */
export async function setInboxReachable(
  userId: string,
  agentId: string,
  reachable: boolean,
  profile: { slug?: unknown; name?: unknown; description?: unknown } = {},
): Promise<Inbox | 'not_found' | 'invalid_request' | 'slug_conflict'> {
  const store = await pomiStore()
  const input = { agentId, userId, newSlug: `handsel_${randomBytes(6).toString('hex')}`, reachable }
  if (store.hasAgents) {
    const [{ eq }, { db }, { agent }] = await Promise.all([import('drizzle-orm'), import('@/lib/db'), import('@/lib/db/schema')])
    const [row] = await db.select({ userId: agent.userId }).from(agent).where(eq(agent.id, agentId))
    if (!row || row.userId !== userId) return 'not_found'
    return (await store.setReachable(input)) ?? 'slug_conflict'
  }

  if (userId !== OPERATOR_ID) return 'not_found'
  const slug = profile.slug === undefined ? undefined : typeof profile.slug === 'string' && SLUG.test(profile.slug) ? profile.slug : null
  const agentName = profile.name === undefined ? undefined : acceptText(profile.name)
  const description = profile.description === undefined ? undefined : acceptText(profile.description)
  if (!/^[\w.:-]{1,128}$/.test(agentId) || slug === null || agentName === null || description === null || (agentName?.length ?? 0) > 120) {
    return 'invalid_request'
  }
  return (await store.setReachable({ ...input, slug, agentName, description })) ?? 'slug_conflict'
}
