/**
 * One external conversation and its owner-approval state. Pure.
 *
 *   held ──run──▶ running ──▶ reply_held ──reply──▶ answered
 *     └──────────────reply (owner's own words)────────▶┘
 *
 * Nothing executes in `held` and nothing leaves in `reply_held`; only an owner
 * action crosses either line. The sender is told `submitted` for all three
 * open states, so it cannot tell which one it is in.
 *
 * For A2A a thread is a task and `answered` is final. For Poppy it is a
 * conversation, and the sender's next message puts it back to `held`.
 */
import type { SignedReceipt } from '@/lib/trust/receipts'

export const OPEN_STATES = ['held', 'running', 'reply_held'] as const
export type ThreadState = (typeof OPEN_STATES)[number] | 'answered' | 'rejected' | 'canceled'

export const MAX_TEXT_CHARS = 4_000
const MAX_TURNS = 200
/** Past this a run is presumed dead and the owner may start another. */
export const RUN_STALE_MS = 10 * 60_000

export type Turn = {
  /** Position in the thread from 1; `ev_<seq>` is the Poppy event id. */
  seq: number
  role: 'user' | 'assistant' | 'closed'
  text: string
  at: number
  /** The sender's id for a user turn, which makes retries idempotent. */
  requestId?: string
  /** An assistant turn the owner wrote or edited, rather than approved as is. */
  human?: boolean
}

export type Thread = {
  id: string
  channel: 'a2a' | 'poppy'
  slug: string
  userId: string
  agentId: string
  agentName: string
  /** Verified card URL (A2A), or operator and subject (Poppy). */
  caller: string
  /** The sender's own name for itself. A claim. */
  callerName: string
  contextId: string
  passport: 'not_checked' | 'verified' | null
  state: ThreadState
  turns: Turn[]
  /** Number of user turns. An owner action names the revision it was looking
   *  at, so a message that arrives meanwhile cannot ride on the approval. */
  revision: number
  run: { taskId: string; revision: number; startedAt: number } | null
  draft: string | null
  runError: string | null
  /** Every receipt a `record-request` run signed. Kept after the draft is sent or replaced. */
  receipts?: { taskId: string; revision: number; receipt: SignedReceipt }[]
  createdAt: number
  updatedAt: number
}

export type Refusal = 'conflict' | 'closed' | 'full' | 'stale' | 'busy' | 'no_text'
export type Step = { ok: true; thread: Thread; changed: boolean } | { ok: false; code: Refusal }

const refuse = (code: Refusal): Step => ({ ok: false, code })
const keep = (thread: Thread): Step => ({ ok: true, thread, changed: false })
const change = (thread: Thread, patch: Partial<Thread>, now: number): Step => ({
  ok: true,
  changed: true,
  thread: { ...thread, ...patch, updatedAt: now },
})

/**
 * Strip characters a person cannot see, so owner and model read the same text:
 * controls except tab and newline, and every format character (bidi overrides,
 * zero-width, tag characters) and unused variation selector, but not a single
 * joiner or U+FE0F, which emoji need.
 */
export function visibleText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|[\u2028\u2029\u115f\u1160\u3164\uffa0]|\p{Variation_Selector}/gu, (c) =>
      '\n\t\u200d\ufe0f'.includes(c) ? c : '',
    )
    .replace(/\u200d{2,}/g, '\u200d')
    .replace(/\ufe0f{2,}/g, '\ufe0f')
    .trim()
}

/** Sanitised text, or null when empty or over the limit. */
export function acceptText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = visibleText(raw)
  return text && [...text].length <= MAX_TEXT_CHARS ? text : null
}

export const isOpen = (t: Thread) => (OPEN_STATES as readonly string[]).includes(t.state)
const isFinal = (t: Thread) =>
  t.state === 'rejected' || t.state === 'canceled' || (t.channel === 'a2a' && t.state === 'answered')

export function openThread(
  input: Pick<Thread, 'id' | 'channel' | 'slug' | 'userId' | 'agentId' | 'agentName' | 'caller' | 'callerName' | 'contextId' | 'passport'> & {
    requestId: string
    text: string
  },
  now: number,
): Thread {
  const { requestId, text, ...rest } = input
  return {
    ...rest,
    state: 'held',
    turns: [{ seq: 1, role: 'user', text, at: now, requestId }],
    revision: 1,
    run: null,
    draft: null,
    runError: null,
    createdAt: now,
    updatedAt: now,
  }
}

export function appendUserTurn(t: Thread, input: { requestId: string; text: string }, now: number): Step {
  const seen = t.turns.find((turn) => turn.requestId === input.requestId)
  if (seen) return seen.text === input.text ? keep(t) : refuse('conflict')
  if (isFinal(t)) return refuse('closed')
  if (t.turns.length >= MAX_TURNS) return refuse('full')
  return change(
    t,
    {
      state: t.state === 'answered' ? 'held' : t.state,
      revision: t.revision + 1,
      turns: [...t.turns, { seq: t.turns.length + 1, role: 'user', text: input.text, at: now, requestId: input.requestId }],
    },
    now,
  )
}

export function cancel(t: Thread, now: number): Step {
  return isFinal(t) ? refuse('closed') : change(t, { state: 'canceled', draft: null }, now)
}

/* ── Owner actions ─────────────────────────────────────────────────────── */

const runAlive = (t: Thread, now: number) => t.state === 'running' && now - (t.run?.startedAt ?? 0) < RUN_STALE_MS

function ownerProblem(t: Thread, revision: number, now: number): Refusal | null {
  if (!isOpen(t)) return 'closed'
  if (runAlive(t, now)) return 'busy'
  return t.revision === revision ? null : 'stale'
}

export function approveRun(t: Thread, input: { revision: number; taskId: string }, now: number): Step {
  const problem = ownerProblem(t, input.revision, now)
  if (problem) return refuse(problem)
  return change(
    t,
    { state: 'running', run: { taskId: input.taskId, revision: t.revision, startedAt: now }, draft: null, runError: null },
    now,
  )
}

export type RunOutcome = { output: string; receipt?: SignedReceipt } | { error: string }

/** Record a run's outcome. A late result from a superseded or canceled run is dropped. */
export function finishRun(t: Thread, taskId: string, result: RunOutcome, now: number): Step {
  if (t.state !== 'running' || t.run?.taskId !== taskId) return keep(t)
  if ('error' in result) return change(t, { state: 'held', runError: result.error }, now)
  const { output, receipt } = result
  return change(
    t,
    {
      state: 'reply_held',
      draft: output,
      ...(receipt && { receipts: [...(t.receipts ?? []), { taskId, revision: t.run.revision, receipt }] }),
    },
    now,
  )
}

/** Send the draft as it is, or the owner's own text instead. */
export function approveReply(t: Thread, input: { revision: number; text?: string }, now: number): Step {
  const problem = ownerProblem(t, input.revision, now)
  if (problem) return refuse(problem)
  const text = input.text ?? t.draft
  if (!text) return refuse('no_text')
  return change(
    t,
    {
      state: 'answered',
      draft: null,
      turns: [...t.turns, { seq: t.turns.length + 1, role: 'assistant', text, at: now, human: text !== t.draft }],
    },
    now,
  )
}

export function reject(t: Thread, now: number): Step {
  if (isFinal(t)) return refuse('closed')
  return change(
    t,
    { state: 'rejected', draft: null, turns: [...t.turns, { seq: t.turns.length + 1, role: 'closed', text: '', at: now }] },
    now,
  )
}
