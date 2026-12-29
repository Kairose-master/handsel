import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { describeError } from './describe-error'
import * as schema from './schema'

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Without a limit an unreachable database holds every request open.
  connectionTimeoutMillis: 10_000,
  // A Worker may not reuse a socket that another request opened.
  ...(process.env.HANDSEL_CF_CORE === '1' && { maxUses: 1 }),
})

// An idle connection the server closes (Neon does, when it suspends) is emitted
// here. Unhandled, it would end the process.
pool.on('error', (error) => console.error('[db] idle connection lost:', describeError(error)))

export const db = drizzle(pool, { schema })
