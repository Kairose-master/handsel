/**
 * Writing to the call graph. `CallGraphWriter` is what callers depend on, so
 * the backend can change; the baseline is the Merkle DAG in dag.ts over
 * whichever `CallGraphStore` this deployment has.
 */
import { describeError } from '@/lib/db/describe-error'
import { trustStorage } from '@/lib/trust/storage'
import { appendCallGraphEvent, type AppendEventInput, type CallGraphEvent, type CallGraphStore } from './dag'

export interface CallGraphWriter {
  /** Without `parentHashes` the event follows the task's current leaves; pass [] for a root. */
  appendEvent(event: AppendEventInput): Promise<CallGraphEvent>
  /** Resolves once everything appended so far is durable. */
  flush(): Promise<void>
}

/** A leaf is missed only when this many newer events exist, which leaves it
 *  valid but without a child. Keeps an append's cost independent of history. */
const LEAF_WINDOW = 32

/**
 * Chaining says "came after", which is weaker than "was caused by", and it
 * carries taint: once a task has seen untrusted data, later events are labelled
 * so too. Two racing appends may share a parent; the next one joins them.
 */
export function merkleDagWriter(store: CallGraphStore): CallGraphWriter {
  return {
    async appendEvent(event) {
      if (event.parentHashes) return appendCallGraphEvent(store, event)
      const recent = await store.recent(event.taskId, LEAF_WINDOW)
      const followed = new Set(recent.flatMap((e) => e.parentHashes))
      const parentHashes = recent.map((e) => e.eventHash).filter((hash) => !followed.has(hash))
      return appendCallGraphEvent(store, { ...event, parentHashes })
    },
    // Nothing is buffered: an append has already been stored when it resolves.
    async flush() {},
  }
}

/**
 * Record an event for a caller whose own work must not depend on it. Never
 * throws: null means it was not recorded, and why is in the log. Use
 * `merkleDagWriter` directly where a missing event has to be an error.
 */
export async function emitCallGraphEvent(event: AppendEventInput): Promise<CallGraphEvent | null> {
  try {
    const writer = merkleDagWriter((await trustStorage()).callGraph)
    const stored = await writer.appendEvent(event)
    await writer.flush()
    return stored
  } catch (error) {
    console.error('[callgraph] event not recorded:', event.eventType, describeError(error))
    return null
  }
}
