import { eq } from 'drizzle-orm'
import { decryptSecret } from '@/lib/crypto'
import { db } from '@/lib/db'
import { agent } from '@/lib/db/schema'

/** What decides whether an agent can answer. Opens the database on import, so skill.ts loads it only for a signed-up user's agent. */
export async function agentModel(agentId: string) {
  const [row] = await db
    .select({ userId: agent.userId, runtimeType: agent.runtimeType, cloudBaseUrl: agent.cloudBaseUrl, cloudApiKeyEnc: agent.cloudApiKeyEnc })
    .from(agent)
    .where(eq(agent.id, agentId))
  if (!row) return null
  let keyWorks = false
  try {
    keyWorks = Boolean(row.cloudApiKeyEnc && decryptSecret(row.cloudApiKeyEnc))
  } catch {
    // Encrypted under a secret this deployment no longer has.
  }
  return { ...row, keyWorks }
}
