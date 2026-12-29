/**
 * What an approved request can run without Postgres when Cloudflare Workers AI
 * is bound: `workers-ai-reply`. One chat completion through `env.AI`, with no
 * tools, no payments and no access to anything but the messages the owner
 * approved. The text it returns is a draft; owner.ts holds it for approval.
 *
 * Cost. The free allocation is 10,000 neurons a day for the whole Cloudflare
 * account, reset at 00:00 UTC, and a Workers Paid account is billed past it.
 * Each run is therefore bounded in size, and runs are counted in PomiStoreDO
 * before the model is called. The limit is lowered for a model whose
 * worst-case run would not fit NEURONS_PER_DAY that many times.
 */
import { fenceUntrusted, untrustedNonce, workerBriefClause } from '@/lib/untrusted-input'
import { cloudflareBinding } from './storage'
import { visibleText, type Thread } from './thread'

export const WORKERS_AI_SKILL = {
  id: 'workers-ai-reply',
  name: 'AI text reply',
  description:
    'Drafts a text answer with a small AI model on Cloudflare Workers AI, a limited number of times a day. The owner approves the request before the model runs and the reply before it is sent. No tools, no payments.',
  tags: ['text', 'ai'],
} as const

/**
 * Small, cheap and answers in plain `response` text. Cloudflare retired
 * `@cf/meta/llama-3.1-8b-instruct` on 2026-05-30; it now answers 410.
 */
export const DEFAULT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro'
const DEFAULT_DAILY_RUNS = 40
const MAX_DAILY_RUNS = 100

const MAX_OUTPUT_TOKENS = 512
/** Both messages together. A token is at least one byte, so this also bounds input tokens. */
const MAX_PROMPT_BYTES = 20_000
const RUN_TIMEOUT_MS = 60_000

/** Under half of the free allocation: preview and production count separately but share it. */
const NEURONS_PER_DAY = 4_800
/** Neurons per million tokens, [input, output]: developers.cloudflare.com/workers-ai/platform/pricing, read 2026-12-29. */
const RATES: Record<string, readonly [number, number]> = {
  [DEFAULT_MODEL]: [1_542, 10_158],
  '@cf/google/gemma-4-26b-a4b-it': [9_091, 27_273],
}
/** Above every text model on that page, for a model not listed here. */
const UNKNOWN_RATE = [130_000, 610_000] as const

export interface WorkersAi {
  run(model: string, input: { messages: ChatMessage[]; max_tokens: number }): Promise<unknown>
}
export type ChatMessage = { role: 'system' | 'user'; content: string }

export const workersAiModel = () => process.env.POMI_WORKERS_AI_MODEL?.trim() || DEFAULT_MODEL

/** Runs allowed per UTC day. 0 turns the skill off; an unreadable setting means the default. */
export function dailyRunLimit(): number {
  const raw = process.env.POMI_WORKERS_AI_DAILY_CAP?.trim()
  const wanted = raw && /^\d+$/.test(raw) ? Math.min(Number(raw), MAX_DAILY_RUNS) : DEFAULT_DAILY_RUNS
  const [input, output] = RATES[workersAiModel()] ?? UNKNOWN_RATE
  const worstRun = (MAX_PROMPT_BYTES * input + MAX_OUTPUT_TOKENS * output) / 1_000_000
  return Math.min(wanted, Math.floor(NEURONS_PER_DAY / worstRun))
}

/** The day the free allocation counts, which is UTC. */
export const allocationDay = (now: number) => new Date(now).toISOString().slice(0, 10)

/** The `AI` binding, or null where it is absent or the skill is turned off. */
export function workersAi(): WorkersAi | null {
  const ai = cloudflareBinding('AI') as WorkersAi | undefined
  return typeof ai?.run === 'function' && dailyRunLimit() > 0 ? ai : null
}

/** The whole prompt, or null when the conversation is too long. It is never shortened silently. */
export function workersAiMessages(thread: Thread): ChatMessage[] | null {
  const conversation = thread.turns
    .filter((t) => t.role !== 'closed')
    .map((t) => `${t.role === 'user' ? 'External agent' : 'You'}: ${t.text}`)
    .join('\n\n')
  const nonce = untrustedNonce() // minted after the sender wrote
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: [
        `You are ${thread.agentName}, an agent on Handsel. Write the reply to the external agent's latest message, in the language of that message. Plain text only, at most 150 words. You have no tools and can take no action, so never claim to have done, booked, sent or paid anything.`,
        workerBriefClause(nonce),
      ].join('\n\n'),
    },
    { role: 'user', content: fenceUntrusted('external request', conversation, nonce) },
  ]
  return messages.reduce((n, m) => n + Buffer.byteLength(m.content), 0) <= MAX_PROMPT_BYTES ? messages : null
}

/** Older models answer `{ response }`, newer ones in the OpenAI shape. */
function answerOf(raw: unknown): { text: string; cut: boolean } {
  const result = (raw ?? {}) as {
    response?: unknown
    choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]
    usage?: { completion_tokens?: unknown }
  }
  const choice = result.choices?.[0]
  const text = typeof result.response === 'string' ? result.response : choice?.message?.content
  return {
    text: typeof text === 'string' ? visibleText(text) : '',
    cut: choice?.finish_reason === 'length' || Number(result.usage?.completion_tokens) >= MAX_OUTPUT_TOKENS,
  }
}

/** Call only after a run was reserved. A failed run stays counted, since it may have used neurons. */
export async function runWorkersAi(ai: WorkersAi, messages: ChatMessage[]): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error('Workers AI did not answer in time.')), RUN_TIMEOUT_MS)
    })
    const { text, cut } = answerOf(await Promise.race([ai.run(workersAiModel(), { messages, max_tokens: MAX_OUTPUT_TOKENS }), timeout]))
    if (!text) throw new Error('Workers AI returned no text.')
    if (cut) throw new Error('The AI answer was cut off at its length limit. Run it again or write the reply yourself.')
    return text
  } finally {
    clearTimeout(timer)
  }
}
