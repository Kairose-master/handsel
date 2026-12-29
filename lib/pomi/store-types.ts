/** The storage contract, shared by store.ts (Postgres) and durable-store.ts. */
import { createHash } from 'node:crypto'
import type { Step, Thread } from './thread'

export type Inbox = {
  slug: string
  agentId: string
  userId: string
  reachable: boolean
  /** Set only where the `agent` table is not in the same store. */
  agentName?: string
  description?: string | null
}

export interface PomiStore {
  /** Whether the `agent` table is in this same store. It says nothing about any agent being able to answer: skill-choice.ts does. */
  readonly hasAgents: boolean
  /** Workers AI runs per UTC day. Absent with Postgres, where the agent's own model answers. */
  readonly aiRuns?: {
    /** Count one run atomically. False once `limit` runs are used that day. */
    reserve(day: string, limit: number): Promise<boolean>
    used(day: string): Promise<number>
  }
  /** Public name and description of the inbox's agent. Null when it is gone. */
  agentOf(inbox: Inbox): Promise<{ agentName: string; description: string | null } | null>
  inbox(slug: string): Promise<Inbox | null>
  inboxesOf(userId: string): Promise<Inbox[]>
  /**
   * Create the agent's inbox on first use; the slug never changes. `slug`,
   * `agentName` and `description` apply only without an `agent` table. Null
   * when the requested slug cannot be this agent's.
   */
  setReachable(input: {
    agentId: string
    userId: string
    newSlug: string
    reachable: boolean
    slug?: string
    agentName?: string
    description?: string
  }): Promise<Inbox | null>
  isBlocked(slug: string, caller: string): Promise<boolean>
  block(slug: string, caller: string): Promise<void>
  openCount(slug: string, caller?: string): Promise<number>
  /** Insert, or return the thread this same request already created. */
  create(thread: Thread): Promise<{ thread: Thread; created: boolean }>
  findStarted(input: Pick<Thread, 'channel' | 'slug' | 'caller'> & { requestId: string }): Promise<Thread | null>
  get(id: string): Promise<Thread | null>
  listFor(userId: string): Promise<Thread[]>
  /** Apply a pure step atomically. Null when the thread does not exist. */
  update(id: string, step: (thread: Thread) => Step): Promise<Step | null>
}

export const startKey = (t: Pick<Thread, 'channel' | 'slug' | 'caller'>, requestId: string) =>
  createHash('sha256').update(JSON.stringify([t.channel, t.slug, t.caller, requestId])).digest('hex')
