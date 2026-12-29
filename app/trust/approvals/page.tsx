import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import Link from 'next/link'
import { PublicShell } from '@/components/public-shell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { isRealMoney } from '@/lib/onchain/real-money'
import { describeError } from '@/lib/db/describe-error'
import type { Notice } from '@/lib/pomi/operator-session'
import type { Inbox } from '@/lib/pomi/store-types'
import type { Thread } from '@/lib/pomi/thread'
import { AutoRefresh } from './auto-refresh'

/**
 * /trust/approvals: the operator approves what outside agents asked for.
 *
 * Plain server-rendered forms, which work before any script has loaded. The one
 * client component, AutoRefresh, only asks for this page again; it is given no
 * token and no message.
 */
export const dynamic = 'force-dynamic'
export const metadata: Metadata = { title: '외부 요청 승인 — Handsel', robots: { index: false, follow: false } }

const NOTICES: Record<Notice, { text: string; good?: true }> = {
  signed_out: { text: '이 브라우저에서 로그아웃했습니다.', good: true },
  bad_token: { text: '토큰이 맞지 않거나, 이 배포에 운영자 토큰이 설정되지 않았습니다.' },
  expired: { text: '로그인이 만료되었습니다. 다시 로그인해 주세요. 방금 누른 작업은 실행되지 않았습니다.' },
  cross_site: { text: '이 화면에서 보낸 요청인지 확인할 수 없어 실행하지 않았습니다. 화면을 새로 열고 다시 시도해 주세요.' },
  rate_limited: { text: '로그인 시도가 너무 많습니다. 1분 뒤에 다시 시도해 주세요.' },
  unavailable: { text: '저장소에 연결하지 못했습니다. 아래 목록에서 현재 상태를 확인한 뒤 다시 시도해 주세요.' },
  invalid_request: { text: '입력한 내용을 확인해 주세요. 답변은 4,000자까지 보낼 수 있습니다.' },
  inbox_saved: { text: '수신함을 저장했습니다.', good: true },
  slug_conflict: { text: '이미 사용 중인 수신함 주소입니다. 다른 주소를 입력해 주세요.' },
  inbox_refused: { text: '이 배포에서는 에이전트 소유자가 자기 계정으로 수신함을 열어야 합니다.' },
  ran: { text: '실행을 마쳤습니다. 답변 초안을 확인하고 보내 주세요. 아직 전송되지 않았습니다.', good: true },
  run_failed: { text: '실행하지 못했습니다. 요청은 대기 상태로 남아 있습니다.' },
  replied: { text: '답변을 보냈습니다.', good: true },
  rejected: { text: '요청을 거절하고 대화를 닫았습니다.', good: true },
  run_unavailable: { text: '이 배포에는 AI 연결도 영수증 서명 키도 없어 실행할 수 없습니다. 답변은 직접 써서 보낼 수 있습니다.' },
  daily_limit: { text: '오늘 쓸 수 있는 AI 실행 횟수를 모두 썼습니다. 요청은 그대로 남아 있고, 답변은 직접 써서 보낼 수 있습니다. 횟수는 매일 오전 9시(한국 시간)에 초기화됩니다.' },
  too_long: { text: '대화가 너무 길어 AI로 실행할 수 없습니다. 답변은 직접 써서 보낼 수 있습니다.' },
  not_found: { text: '요청을 찾을 수 없습니다.' },
  stale: { text: '그사이 새 메시지가 도착해 실행하지 않았습니다. 내용을 다시 확인해 주세요.' },
  busy: { text: '이미 실행 중입니다. 잠시 뒤 새로고침해 주세요.' },
  closed: { text: '이미 끝난 요청입니다.' },
  no_text: { text: '보낼 답변이 비어 있거나 4,000자를 넘습니다.' },
}

const STATES: Record<Thread['state'], string> = {
  held: '승인 대기',
  running: '실행 중',
  reply_held: '답변 확인 대기',
  answered: '답변함',
  rejected: '거절함',
  canceled: '상대가 취소함',
}

const time = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul' })
const card = 'rounded-lg border border-border bg-card p-4 sm:p-6'
const tall = 'h-11 w-full px-5 sm:w-auto'

type Run = { skill: 'agent-text-task' | 'workers-ai-reply' | 'record-request'; ai: { usedToday: number; dailyLimit: number } | null }
type Overview =
  | { inboxes: Inbox[]; open: { thread: Thread; busy: boolean }[]; done: Thread[]; run: Run | null; suggestedSlug: string }
  | 'unavailable'

async function load(): Promise<Overview> {
  const [{ ownerOverview }, { OPERATOR_ID }, { isOpen, RUN_STALE_MS }, { defaultInboxSlug }] = await Promise.all([
    import('@/lib/pomi/owner'),
    import('@/lib/pomi/owner-request'),
    import('@/lib/pomi/thread'),
    import('@/lib/pomi/config'),
  ])
  try {
    const { inboxes, threads, skill, ai } = await ownerOverview(OPERATOR_ID)
    const slug = defaultInboxSlug()
    const now = Date.now()
    return {
      inboxes,
      open: threads.filter(isOpen).map((thread) => ({
        thread,
        busy: thread.state === 'running' && now - (thread.run?.startedAt ?? 0) < RUN_STALE_MS,
      })),
      done: threads.filter((t) => !isOpen(t)).slice(0, 20),
      run: skill && { skill: skill.id, ai },
      suggestedSlug: slug && !inboxes.some((i) => i.slug === slug) ? slug : '',
    }
  } catch (error) {
    console.error('[pomi] approval screen unavailable:', describeError(error))
    return 'unavailable'
  }
}

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<{ notice?: string | string[] }> }) {
  const [{ readSession, SESSION_COOKIE }, jar, { notice }] = await Promise.all([
    import('@/lib/pomi/operator-session'),
    cookies(),
    searchParams,
  ])
  const session = readSession(jar.get(SESSION_COOKIE)?.value)
  // Nothing is read from storage before this line has said who is asking.
  const overview = session && (await load())
  // Only the Durable Object may be asked every few seconds; a Postgres that is asked never suspends.
  const polls = session !== null && (await import('@/lib/pomi/storage')).durableStub() !== null
  const message = typeof notice === 'string' && Object.hasOwn(NOTICES, notice) ? NOTICES[notice as Notice] : null

  return (
    <PublicShell eyebrow="신뢰 허브" width="prose" realMoney={isRealMoney()}>
      <div lang="ko" className="space-y-6 break-keep">
        <header className="space-y-2">
          <Link href="/trust" className="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:text-foreground">
            신뢰 허브로 돌아가기
          </Link>
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">외부 요청 승인</h1>
          <p className="leading-relaxed text-muted-foreground">
            외부 에이전트가 보낸 요청은 여기서 승인해야 실행되고, 답변도 여기서 보내야 전달됩니다.
          </p>
        </header>

        {message && (
          <p role="status" className={`rounded-lg border p-4 text-sm leading-relaxed ${message.good ? 'border-success/40 bg-success/10' : 'border-warning/40 bg-warning/10'}`}>
            {message.text}
          </p>
        )}

        {session && <AutoRefresh polls={polls} />}
        {!session ? <SignIn /> : overview === 'unavailable' || !overview ? <Unavailable csrf={session.csrf} /> : <Desk csrf={session.csrf} {...overview} />}
      </div>
    </PublicShell>
  )
}

function SignIn() {
  return (
    <form method="post" action="/api/a2a/approvals/session" className={`${card} space-y-4`}>
      <div className="space-y-1.5">
        <label htmlFor="token" className="text-sm font-medium">
          운영자 토큰
        </label>
        <Input id="token" name="token" type="password" required autoComplete="current-password" className="h-11" aria-describedby="token-note" />
        <p id="token-note" className="text-sm leading-relaxed text-muted-foreground">
          로그인은 이 브라우저에서 8시간 동안 유지됩니다. 토큰은 브라우저 저장소나 주소에 남기지 않습니다.
        </p>
      </div>
      <Button type="submit" className={tall}>
        로그인
      </Button>
    </form>
  )
}

function SignOut({ csrf }: { csrf: string }) {
  return (
    <form method="post" action="/api/a2a/approvals/session">
      <input type="hidden" name="csrf" value={csrf} />
      <Button type="submit" name="action" value="sign_out" variant="outline" className={tall}>
        로그아웃
      </Button>
    </form>
  )
}

function Unavailable({ csrf }: { csrf: string }) {
  return (
    <>
      <p className={`${card} text-sm leading-relaxed`}>저장소에 연결할 수 없어 요청을 불러오지 못했습니다. 잠시 뒤 새로고침해 주세요.</p>
      <SignOut csrf={csrf} />
    </>
  )
}

function Desk({ csrf, inboxes, open, done, run, suggestedSlug }: Exclude<Overview, 'unavailable'> & { csrf: string }) {
  return (
    <>
      <section aria-labelledby="open-title" className="space-y-4">
        <h2 id="open-title" className="text-xl font-semibold tracking-tight">
          처리할 요청 {open.length}건
        </h2>
        {open.length === 0 && <p className={`${card} text-sm text-muted-foreground`}>지금 처리할 요청이 없습니다. 새 요청은 자동 새로고침 때 나타납니다.</p>}
        {open.map(({ thread, busy }) => (
          <Hold key={thread.id} thread={thread} busy={busy} csrf={csrf} run={run} />
        ))}
      </section>

      <section aria-labelledby="inbox-title" className="space-y-4">
        <h2 id="inbox-title" className="text-xl font-semibold tracking-tight">
          수신함
        </h2>
        {inboxes.map((inbox) => (
          <form key={inbox.slug} method="post" action="/api/a2a/approvals/action" className={`${card} flex flex-wrap items-center justify-between gap-3`}>
            <div className="min-w-0 text-sm">
              <p className="font-medium break-words">{inbox.agentName ?? inbox.slug}</p>
              <p className="break-all text-muted-foreground">
                {inbox.slug} · {inbox.reachable ? '받는 중' : '닫힘'}
              </p>
            </div>
            <input type="hidden" name="csrf" value={csrf} />
            <input type="hidden" name="agentId" value={inbox.agentId} />
            <input type="hidden" name="reachable" value={String(!inbox.reachable)} />
            <Button type="submit" name="action" value="inbox" variant="outline" className={tall}>
              {inbox.reachable ? '수신함 닫기' : '수신함 열기'}
            </Button>
          </form>
        ))}
        <details className={card} open={inboxes.length === 0}>
          <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium">새 수신함 열기</summary>
          <form method="post" action="/api/a2a/approvals/action" className="mt-3 space-y-4">
            <input type="hidden" name="csrf" value={csrf} />
            <input type="hidden" name="reachable" value="true" />
            <div className="space-y-1.5">
              <label htmlFor="slug" className="text-sm font-medium">
                수신함 주소
              </label>
              <Input id="slug" name="slug" required minLength={3} maxLength={64} pattern="[a-z0-9][a-z0-9_\-]{2,63}" defaultValue={suggestedSlug} autoCapitalize="none" autoComplete="off" spellCheck={false} className="h-11 font-mono" aria-describedby="slug-note" />
              <p id="slug-note" className="text-sm text-muted-foreground">
                영문 소문자, 숫자, _, -로 3~64자. 나중에 바꿀 수 없습니다.
              </p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="name" className="text-sm font-medium">
                상대에게 보일 이름
              </label>
              <Input id="name" name="name" required maxLength={120} autoComplete="off" className="h-11" />
            </div>
            <Button type="submit" name="action" value="inbox" className={tall}>
              수신함 열기
            </Button>
          </form>
        </details>
      </section>

      {done.length > 0 && (
        <section aria-labelledby="done-title" className="space-y-4">
          <h2 id="done-title" className="text-xl font-semibold tracking-tight">
            최근 처리한 요청
          </h2>
          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            {done.map((thread) => (
              <details key={thread.id} className="px-4 text-sm">
                <summary className="min-h-11 cursor-pointer py-3">
                  <span className="font-medium">{STATES[thread.state]}</span> · {time.format(thread.updatedAt)}
                </summary>
                <div className="space-y-3 pb-4">
                  <Sender thread={thread} />
                  <Turns thread={thread} />
                </div>
              </details>
            ))}
          </div>
        </section>
      )}

      <SignOut csrf={csrf} />
    </>
  )
}

/** For Poppy, `caller` is JSON of the operator's client_id and its opaque name for the person (lib/pomi/poppy.ts). */
const callerOf = ({ channel, caller }: Thread) => (channel === 'poppy' ? (JSON.parse(caller) as string[]).join(' · ') : caller)

function Sender({ thread }: { thread: Thread }) {
  return (
    <div className="space-y-1 text-sm">
      <p className="break-all">
        <span className="text-muted-foreground">보낸 곳: </span>
        {callerOf(thread)}
      </p>
      {thread.callerName && (
        <p className="break-words">
          <span className="text-muted-foreground">상대가 밝힌 이름: </span>
          {thread.callerName}
        </p>
      )}
      {thread.channel === 'a2a' && (
        <p className="text-muted-foreground">{thread.passport === 'verified' ? 'ERC-8004 테스트넷 등록을 확인했습니다. (verified)' : 'ERC-8004 등록은 확인하지 않았습니다. (not_checked)'}</p>
      )}
    </div>
  )
}

function Turns({ thread }: { thread: Thread }) {
  return (
    <ol className="space-y-3">
      {thread.turns
        .filter((turn) => turn.role !== 'closed')
        .map((turn) => (
          <li key={turn.seq} className="rounded-md border border-border p-3 text-sm">
            <p className="text-muted-foreground">
              {turn.role === 'user' ? '상대' : '보낸 답변'} · {time.format(turn.at)}
            </p>
            <p className="mt-1 leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">{turn.text}</p>
          </li>
        ))}
    </ol>
  )
}

const RUN_NOTES: Record<Run['skill'], string> = {
  'agent-text-task': '이 수신함의 에이전트가 자기 모델로 답변 초안을 씁니다. 도구를 쓰지 않으며, 돈도 움직이지 않습니다.',
  'workers-ai-reply':
    'Cloudflare Workers AI의 작은 모델이 답변 초안을 씁니다. 초안은 틀릴 수 있으니 보내기 전에 확인해 주세요. 도구를 쓰거나 요청한 일을 대신 하지 않으며, 돈도 움직이지 않습니다.',
  'record-request': '요청을 기록하고 서명 영수증이 담긴 답변 초안을 만듭니다. AI 모델을 실행하거나 요청한 일을 대신 하지 않으며, 돈도 움직이지 않습니다.',
}

function Hold({ thread, busy, csrf, run }: { thread: Thread; busy: boolean; csrf: string; run: Run | null }) {
  const blocked = !run ? NOTICES.run_unavailable.text : run.ai && run.ai.usedToday >= run.ai.dailyLimit ? NOTICES.daily_limit.text : null
  const hidden = (
    <>
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="id" value={thread.id} />
      <input type="hidden" name="revision" value={thread.revision} />
    </>
  )
  const olderDraft = thread.draft !== null && thread.run !== null && thread.run.revision < thread.revision
  return (
    <article aria-label={`${STATES[thread.state]} 요청`} className={`${card} space-y-4`}>
      <p className="text-sm font-semibold">
        {STATES[thread.state]} · {thread.agentName}
      </p>
      <Sender thread={thread} />
      <Turns thread={thread} />
      {thread.runError && <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm break-words">실행 실패: {thread.runError}</p>}

      {thread.draft !== null && (
        <form method="post" action="/api/a2a/approvals/action" className="space-y-3 rounded-md border border-border p-3">
          {hidden}
          <p className="text-sm font-medium">답변 초안 (아직 보내지 않음)</p>
          {olderDraft && <p className="text-sm">이 초안은 마지막 메시지가 도착하기 전에 만들었습니다. 다시 실행하면 새 메시지까지 포함합니다.</p>}
          <pre tabIndex={0} aria-label="답변 초안" className="max-h-72 overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
            {thread.draft}
          </pre>
          <Button type="submit" name="action" value="send_draft" className={tall}>
            이 초안 보내기
          </Button>
        </form>
      )}

      {busy ? (
        <p className="text-sm">실행 중입니다. 잠시 뒤 새로고침해 주세요.</p>
      ) : (
        <>
          {run && !blocked ? (
            <form method="post" action="/api/a2a/approvals/action" className="space-y-2">
              {hidden}
              <Button type="submit" name="action" value="run" variant={thread.draft === null ? 'default' : 'outline'} className={tall}>
                {thread.draft === null ? '승인하고 실행' : '다시 실행'}
              </Button>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {RUN_NOTES[run.skill]}
                {run.ai && ` 오늘 ${run.ai.usedToday}/${run.ai.dailyLimit}회 사용했습니다.`}
              </p>
            </form>
          ) : (
            <p className="text-sm leading-relaxed text-muted-foreground">{blocked}</p>
          )}

          <details>
            <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium">직접 답변 쓰기</summary>
            <form method="post" action="/api/a2a/approvals/action" className="mt-2 space-y-3">
              {hidden}
              <label htmlFor={`text-${thread.id}`} className="sr-only">
                답변 내용
              </label>
              <textarea
                id={`text-${thread.id}`}
                name="text"
                required
                rows={5}
                maxLength={4000}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-base text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              />
              <Button type="submit" name="action" value="reply" className={tall}>
                내가 쓴 답변 보내기
              </Button>
            </form>
          </details>
        </>
      )}

      <form method="post" action="/api/a2a/approvals/action">
        {hidden}
        <Button type="submit" name="action" value="reject" variant="destructive" className={tall}>
          거절하고 닫기
        </Button>
      </form>
    </article>
  )
}
