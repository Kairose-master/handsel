/**
 * Single-use `jti` enforcement, stored in Cloudflare D1 or a Durable Object.
 *
 * A Worker isolate's memory is neither shared nor durable, so an in-memory set
 * would accept the same token once per isolate. There is deliberately no
 * fallback: `replayGuard()` returns null without either binding, and callers
 * must then refuse the request.
 */
import { createHash } from 'node:crypto'
import type { DurablePomiStub } from './durable-store'
import { cloudflareBinding, durableStub } from './storage'

export const REPLAY_BINDING = 'POMI_REPLAY_DB'

/** The verifiers accept whole seconds; without slack a token could outlive its
 *  own replay record by a fraction of one. */
const EXPIRY_SLACK_MS = 60_000

/** The part of Cloudflare's D1Database used here. */
export interface ReplayDatabase {
  prepare(sql: string): {
    bind(...values: unknown[]): { run(): Promise<{ meta: { changes?: number } }> }
  }
}

export type ReplayScope = 'poppy' | 'a2a'
/** True when the key was unused. Rejects when storage cannot answer. */
export type ReplayGuard = (scope: ReplayScope, key: string, expiresAtMs: number) => Promise<boolean>

const replayId = (scope: ReplayScope, key: string) => createHash('sha256').update(`${scope}\n${key}`).digest('hex')

export function d1ReplayGuard(db: ReplayDatabase, now: () => number = Date.now): ReplayGuard {
  return async (scope, key, expiresAtMs) => {
    const nowMs = now()
    await db
      .prepare('CREATE TABLE IF NOT EXISTS pomi_replay (key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)')
      .bind()
      .run()
    await db
      .prepare('DELETE FROM pomi_replay WHERE key IN (SELECT key FROM pomi_replay WHERE expires_at <= ? LIMIT 100)')
      .bind(nowMs)
      .run()
    // The insert is the check, so two concurrent uses cannot both win.
    const { meta } = await db
      .prepare('INSERT INTO pomi_replay (key, expires_at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING')
      .bind(replayId(scope, key), Math.ceil(expiresAtMs) + EXPIRY_SLACK_MS)
      .run()
    if (typeof meta?.changes !== 'number') throw new Error('D1 did not report whether the jti was recorded')
    return meta.changes === 1
  }
}

/** The same guarantee from the Durable Object that also holds the threads. */
export function durableReplayGuard(stub: Pick<DurablePomiStub, 'useOnce'>, now: () => number = Date.now): ReplayGuard {
  return (scope, key, expiresAtMs) =>
    stub.useOnce(replayId(scope, key), Math.ceil(expiresAtMs) + EXPIRY_SLACK_MS, now())
}

/** The guard for this request: D1 when bound, else the Durable Object, else null. */
export function replayGuard(): ReplayGuard | null {
  const db = cloudflareBinding(REPLAY_BINDING) as ReplayDatabase | undefined
  if (typeof db?.prepare === 'function') return d1ReplayGuard(db)
  const stub = durableStub()
  return stub && durableReplayGuard(stub)
}
