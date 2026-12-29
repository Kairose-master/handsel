import { noStore, ownerBody, ownerId, refuseOwner, withStorage } from '@/lib/pomi/owner-request'

export const maxDuration = 150 // `run` waits for the agent's answer

/**
 * POST /api/a2a/holds/:id { action, revision, text? }: the owner's decision.
 *   run     execute the skill on this thread: `agent-text-task` with Postgres,
 *           else `record-request`. The result stays held. 501 without
 *           Postgres and without HANDSEL_RECEIPT_SIGNING_KEY
 *   reply   release the draft, or `text` instead of it
 *   reject  close the thread
 *   block   close it and refuse this sender from now on
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await ownerId(request)
  if (typeof user !== 'string') return user
  const { ownerAct, OWNER_ACTIONS } = await import('@/lib/pomi/owner')
  const body = await ownerBody(request)
  const action = OWNER_ACTIONS.find((a) => a === body?.action)
  const { revision, text } = body ?? {}
  if (
    !action ||
    (revision !== undefined && !Number.isSafeInteger(revision)) ||
    (text !== undefined && (typeof text !== 'string' || action !== 'reply'))
  ) {
    return refuseOwner('invalid_request', 400)
  }
  return withStorage(async () => {
    const result = await ownerAct(user, (await params).id, {
      action,
      revision: revision as number | undefined,
      text: text as string | undefined,
    })
    if (result.ok) return Response.json({ thread: result.thread }, { headers: noStore })
    const statuses: Partial<Record<typeof result.code, number>> = { not_found: 404, invalid_request: 400, no_text: 400, run_unavailable: 501 }
    return refuseOwner(result.code, statuses[result.code] ?? 409)
  })
}
