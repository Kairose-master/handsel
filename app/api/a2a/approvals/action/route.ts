import type { Notice } from '@/lib/pomi/operator-session'

/**
 * POST a form from the approval screen. `action` is one of
 *   inbox       open or close an inbox: slug, agentId?, name?, reachable
 *   run         run the skill on a held request; the result stays held
 *   send_draft  release the draft as it is
 *   reply       release `text` instead. Empty text is refused, never replaced by the draft
 *   reject      close the thread
 */
export async function POST(request: Request) {
  const { backToScreen, operatorForm } = await import('@/lib/pomi/operator-session')
  const form = await operatorForm(request)
  if (form instanceof Response) return form
  const [{ ownerAct, setInboxReachable }, { OPERATOR_ID }, { StorageUnavailable }] = await Promise.all([
    import('@/lib/pomi/owner'),
    import('@/lib/pomi/owner-request'),
    import('@/lib/pomi/storage'),
  ])

  async function decide(form: URLSearchParams): Promise<Notice> {
    const given = (name: string) => form.get(name)?.trim() || undefined
    const action = form.get('action')
    if (action === 'inbox') {
      const slug = given('slug')
      const agentId = given('agentId') ?? slug
      if (!agentId) return 'invalid_request'
      const inbox = await setInboxReachable(OPERATOR_ID, agentId, form.get('reachable') === 'true', { slug, name: given('name') })
      return typeof inbox !== 'string' ? 'inbox_saved' : inbox === 'not_found' ? 'inbox_refused' : inbox
    }

    const id = given('id')
    const revision = Number(given('revision'))
    if (!id || !Number.isSafeInteger(revision)) return 'invalid_request'
    if (action === 'run') {
      const result = await ownerAct(OPERATOR_ID, id, { action, revision })
      return result.ok ? (result.thread.runError ? 'run_failed' : 'ran') : noticeOf(result.code)
    }
    if (action === 'send_draft' || action === 'reply') {
      const text = action === 'reply' ? (form.get('text') ?? '') : undefined
      const result = await ownerAct(OPERATOR_ID, id, { action: 'reply', revision, text })
      return result.ok ? 'replied' : noticeOf(result.code)
    }
    if (action === 'reject') {
      const result = await ownerAct(OPERATOR_ID, id, { action })
      return result.ok ? 'rejected' : noticeOf(result.code)
    }
    return 'invalid_request'
  }

  try {
    return backToScreen(await decide(form))
  } catch (error) {
    console.error('[pomi] approval action failed:', error instanceof StorageUnavailable ? error.message : error)
    return backToScreen('unavailable')
  }
}

/** `conflict` and `full` answer senders, not the owner; they cannot come from these actions. */
const noticeOf = (code: Notice | 'conflict' | 'full'): Notice => (code === 'conflict' || code === 'full' ? 'invalid_request' : code)
