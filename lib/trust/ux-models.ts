/**
 * What the trust hub says, decided away from the components that say it.
 *
 * Pure and stateless: no clock, no network, no storage. Callers pass `nowMs`.
 *
 * One rule runs through the file. Anything unknown (a missing verdict, an
 * unrecognised error, a verifier that did not answer) resolves to the state
 * that moves no money and claims no proof. None of these helpers verifies a
 * signature: `prevalidateReceipt` checks shape only, and
 * `interpretVerifyResponse` reports what a verifier said.
 */

/* ── Errors ──────────────────────────────────────────────────────────── */

export const TRUST_ERROR_CODES = [
  'missing_signature',
  'invalid_signature',
  'replay_nonce',
  'clock_skew',
  'overspend',
  'mandate_expired',
  'mandate_revoked',
  'hard_blocked',
  'self_evaluation',
  'indeterminate',
  'malformed_receipt',
  'correlation_mismatch',
  'network_offline',
  'verifier_unavailable',
  'unknown',
] as const

export type TrustErrorCode = (typeof TRUST_ERROR_CODES)[number]

export type TrustErrorView = {
  code: TrustErrorCode
  title: string
  description: string
  /** What the reader should do next. */
  recovery: string
  /** Whether repeating the SAME request can succeed. */
  retryable: boolean
  /** Always true: no code in this table lets a request through. */
  failClosed: true
}

export const CLOCK_SKEW_SECONDS = 300

const ERROR_COPY: Record<TrustErrorCode, Omit<TrustErrorView, 'code' | 'failClosed'>> = {
  missing_signature: {
    title: '서명이 없습니다',
    description: '누가 보냈는지 확인할 수 없어 요청을 처리하지 않았습니다.',
    recovery: '연결한 클라이언트에서 Ed25519 서명을 켠 뒤 다시 보내세요.',
    retryable: false,
  },
  invalid_signature: {
    title: '서명이 맞지 않습니다',
    description: '내용이 서명 후에 바뀌었거나 다른 키로 서명되었습니다.',
    recovery: '원본을 수정하지 말고 다시 받아 확인하세요. 계속 실패하면 서명자의 공개키를 확인하세요.',
    retryable: false,
  },
  replay_nonce: {
    title: '이미 사용한 요청입니다',
    description: '같은 논스(nonce)가 다시 들어와 중복 실행을 막았습니다.',
    recovery: '먼저 이전 요청의 처리 결과를 확인하세요. 처리되지 않았다면 새 논스로 다시 서명하세요.',
    retryable: false,
  },
  clock_skew: {
    title: '시각이 맞지 않습니다',
    description: `서명 시각이 서버 시각과 ${CLOCK_SKEW_SECONDS}초 넘게 차이 납니다.`,
    recovery: '기기의 자동 시각 설정을 켠 뒤 새로 서명해 보내세요.',
    retryable: false,
  },
  overspend: {
    title: '위임 한도를 넘었습니다',
    description: '건별 또는 일일 상한을 넘는 금액이라 실행하지 않았습니다.',
    recovery: '금액을 줄이거나, 필요한 만큼 한도를 정해 새 맨데이트에 동의하세요.',
    retryable: false,
  },
  mandate_expired: {
    title: '위임 기간이 끝났습니다',
    description: '만료된 맨데이트로는 어떤 작업도 실행할 수 없습니다.',
    recovery: '한도와 만료 시각을 확인하고 새 맨데이트에 동의하세요.',
    retryable: false,
  },
  mandate_revoked: {
    title: '철회된 위임입니다',
    description: '철회한 맨데이트는 다시 사용할 수 없습니다.',
    recovery: '계속 맡기려면 새 맨데이트에 동의하세요.',
    retryable: false,
  },
  hard_blocked: {
    title: '허용되지 않는 작업입니다',
    description: 'credentials(인증 정보)와 payment(결제) 도구의 무단 실행은 도구 등급과 관계없이 차단됩니다.',
    recovery: '요청한 에이전트와 작업 내용을 확인하세요. 인증 정보는 채팅이나 작업 설명에 붙여넣지 마세요.',
    retryable: false,
  },
  self_evaluation: {
    title: '평가자가 독립적이지 않습니다',
    description: '요청자, 작업자, 평가자 중 같은 주체가 있어 채점 결과를 인정하지 않았습니다.',
    recovery: '요청자와 작업자가 아닌 다른 평가자를 지정해 다시 채점하세요.',
    retryable: false,
  },
  indeterminate: {
    title: '아직 판정이 없습니다',
    description: '채점 결과가 미판정(passed: null)이라 대금을 자동 지급하지 않습니다.',
    recovery: '평가자에게 재채점을 요청하거나, 요청자가 검토 기한 안에 직접 결정하세요.',
    retryable: false,
  },
  malformed_receipt: {
    title: '영수증 형식이 올바르지 않습니다',
    description: '필요한 항목이 없거나 읽을 수 없는 값이 있습니다.',
    recovery: '클라이언트에서 영수증 JSON 전체를 다시 복사해 붙여넣으세요.',
    retryable: false,
  },
  correlation_mismatch: {
    title: '다른 요청의 영수증입니다',
    description: '영수증의 요청 ID, 요청 해시 또는 논스가 확인하려는 요청과 다릅니다.',
    recovery: '내가 보낸 요청의 값과 비교하고, 그 요청에 대한 영수증을 다시 받으세요.',
    retryable: false,
  },
  network_offline: {
    title: '네트워크에 연결할 수 없습니다',
    description: '결과를 확인하지 못했습니다. 확인되기 전까지 완료로 처리하지 않습니다.',
    recovery: '인터넷 연결을 확인한 뒤 다시 시도하세요.',
    retryable: true,
  },
  verifier_unavailable: {
    title: '서명을 검증하지 못했습니다',
    description: '검증 서버가 응답하지 않거나 아직 제공되지 않습니다. 형식이 맞아도 유효한 영수증이라는 뜻은 아닙니다.',
    recovery: '잠시 후 다시 시도하세요. 그 전에는 이 영수증을 근거로 대금을 지급하지 마세요.',
    retryable: true,
  },
  unknown: {
    title: '요청을 확인하지 못했습니다',
    description: '원인을 알 수 없어 안전하게 중단했습니다.',
    recovery: '이전 요청의 처리 결과를 먼저 확인하세요. 문제가 계속되면 설정 진단을 실행하세요.',
    retryable: false,
  },
}

export function trustError(code: TrustErrorCode): TrustErrorView {
  return { code, ...ERROR_COPY[code], failClosed: true }
}

/** First match wins, so narrower patterns come before the general ones. */
const ERROR_PATTERNS: ReadonlyArray<readonly [RegExp, TrustErrorCode]> = [
  [/self_?(evaluation|grading|dealing|review)|evaluator_(is|equals|not_independent)/, 'self_evaluation'],
  [/(missing|no|unsigned|absent|required)_?(request_|receipt_)?(signature|sig)|signature_(missing|required|absent)|^unsigned/, 'missing_signature'],
  [/(invalid|bad|wrong)_(\w+_)?(signature|sig)|signature_(\w+_)?(invalid|mismatch|failed)/, 'invalid_signature'],
  [/replay|nonce_(\w+_)?(used|reused|seen|duplicate)|(duplicate|reused|used)_nonce/, 'replay_nonce'],
  [/clock|skew|(stale|expired|invalid|future)_timestamp|timestamp_(\w+_)?(expired|stale|skew|out_of|future|invalid)/, 'clock_skew'],
  [/over_?spen[dt]|(limit|cap|budget)_(\w+_)?exceeded|exceeds_(\w+_)?(limit|cap|budget)/, 'overspend'],
  [/(mandate|consent)_(\w+_)?expired|expired_(mandate|consent)/, 'mandate_expired'],
  [/revoked/, 'mandate_revoked'],
  [/hard_?(block|deny|denied)|(credentials|payment)_(\w+_)?(blocked|denied|forbidden)/, 'hard_blocked'],
  [/indeterminate|passed_null|no_verdict|inconclusive/, 'indeterminate'],
  [/correlation|(request_?id|req_?hash|nonce)_mismatch/, 'correlation_mismatch'],
  [/malformed|invalid_(json|receipt|format)/, 'malformed_receipt'],
  [/offline|failed_to_fetch|network_?(error|request_failed)|load_failed|fetch_failed/, 'network_offline'],
  [/(verifier|service)_unavailable|timeout|timed_out/, 'verifier_unavailable'],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codeFromText(text: string): TrustErrorCode | null {
  const key = text
    .slice(0, 500)
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if ((TRUST_ERROR_CODES as readonly string[]).includes(key)) return key as TrustErrorCode
  return ERROR_PATTERNS.find(([pattern]) => pattern.test(key))?.[1] ?? null
}

/** Accepts a code, an Error, or an API error body. Never throws. */
export function classifyTrustError(input: unknown): TrustErrorView {
  if (typeof input === 'string') return trustError(codeFromText(input) ?? 'unknown')
  if (isRecord(input)) {
    for (const field of ['code', 'error', 'reason', 'message']) {
      const value = input[field]
      const text = typeof value === 'string' ? value : isRecord(value) && typeof value.code === 'string' ? value.code : null
      const code = text ? codeFromText(text) : null
      if (code && code !== 'unknown') return trustError(code)
    }
  }
  return trustError('unknown')
}

/* ── Escrow timeline ─────────────────────────────────────────────────── */

export type EscrowStatus =
  | 'posted'
  | 'accepted'
  | 'submitted'
  | 'graded'
  | 'challenge'
  | 'disputed'
  | 'settled'
  | 'refunded'
  /** Closed by a contract deadline. Nobody judged the work. */
  | 'expired'

export type EscrowSnapshot = {
  status: EscrowStatus
  passed?: boolean | null
  requester?: string | null
  solver?: string | null
  evaluator?: string | null
}

export type EscrowStageId = 'posted' | 'accepted' | 'submitted' | 'graded' | 'challenge' | 'settled'
export type EscrowStageState = 'done' | 'current' | 'upcoming' | 'blocked'
export type EscrowOutcome = 'in_progress' | 'indeterminate' | 'rejected' | 'disputed' | 'paid' | 'refunded' | 'expired' | 'blocked'

export type EscrowTimelineView = {
  outcome: EscrowOutcome
  headline: string
  detail: string
  /** True only when every condition for "지급 완료" was met. */
  paid: boolean
  stages: Array<{ id: EscrowStageId; label: string; description: string; state: EscrowStageState }>
  error: TrustErrorView | null
}

const STAGES: ReadonlyArray<{ id: EscrowStageId; label: string; description: string }> = [
  { id: 'posted', label: '요청 등록', description: '작업 조건을 정하고 대금을 에스크로에 예치합니다.' },
  { id: 'accepted', label: '작업자 수락', description: '작업자가 조건을 확인하고 일을 맡습니다.' },
  { id: 'submitted', label: '결과 제출', description: '결과물과 서명 영수증을 제출합니다.' },
  { id: 'graded', label: '독립 평가자 채점', description: '요청자도 작업자도 아닌 평가자가 채점합니다.' },
  { id: 'challenge', label: '이의제기 창', description: '정산 전에 결과나 판정에 이의를 제기할 수 있습니다.' },
  { id: 'settled', label: '정산 완료', description: '확정된 결과에 따라 대금을 정산합니다.' },
]

const STAGE_INDEX: Record<EscrowStatus, number> = {
  posted: 0,
  accepted: 1,
  submitted: 2,
  graded: 3,
  challenge: 4,
  disputed: 4,
  settled: 5,
  refunded: 5,
  expired: 5,
}

export type Independence = 'verified' | 'violated' | 'unknown'

/** evaluator != solver != requester, all three pairwise distinct. */
export function evaluatorIndependence(snapshot: Pick<EscrowSnapshot, 'requester' | 'solver' | 'evaluator'>): Independence {
  const ids = [snapshot.requester, snapshot.solver, snapshot.evaluator].map((id) => {
    const trimmed = typeof id === 'string' ? id.trim() : ''
    // EVM addresses differ only by checksum case; other id schemes may not.
    return /^0x/i.test(trimmed) ? trimmed.toLowerCase() : trimmed
  })
  const known = ids.filter(Boolean)
  if (new Set(known).size !== known.length) return 'violated'
  return known.length === 3 ? 'verified' : 'unknown'
}

export function mapEscrowTimeline(snapshot: EscrowSnapshot): EscrowTimelineView {
  // `Object.hasOwn` semantics without the ES2022 lib: status can be wire data.
  const known = Object.prototype.hasOwnProperty.call(STAGE_INDEX, snapshot.status)
  const index = known ? STAGE_INDEX[snapshot.status] : 0
  const build = (
    outcome: EscrowOutcome,
    headline: string,
    detail: string,
    options: { blockedAt?: number; complete?: boolean; error?: TrustErrorView } = {},
  ): EscrowTimelineView => ({
    outcome,
    headline,
    detail,
    paid: outcome === 'paid',
    error: options.error ?? null,
    stages: STAGES.map((stage, i) => {
      const at = options.blockedAt ?? index
      const state: EscrowStageState =
        i < at ? 'done' : i > at ? 'upcoming' : options.blockedAt !== undefined ? 'blocked' : options.complete ? 'done' : 'current'
      // A refund or a lapsed deadline did close the job, but it is not a payout.
      const label = i === 5 && outcome === 'refunded' ? '환불 완료' : i === 5 && outcome === 'expired' ? '기한 만료로 종료' : stage.label
      return { ...stage, label, state }
    }),
  })

  if (!known) {
    const error = trustError('unknown')
    return build('blocked', '상태를 확인할 수 없습니다', error.description, { blockedAt: 0, error })
  }

  const independence = evaluatorIndependence(snapshot)
  if (independence === 'violated') {
    const error = trustError('self_evaluation')
    return build('blocked', '자동 지급 차단', error.description, { blockedAt: Math.min(index, 3), error })
  }

  switch (snapshot.status) {
    case 'posted':
      return build('in_progress', '작업자를 기다리는 중', '대금은 에스크로에 보관되어 있습니다.')
    case 'accepted':
      return build('in_progress', '작업 진행 중', '작업자가 결과를 준비하고 있습니다.')
    case 'submitted':
      return build('in_progress', '채점을 기다리는 중', '결과가 제출되었습니다. 판정 전에는 자동 지급되지 않습니다.')
    case 'refunded':
      return build('refunded', '환불 완료', '대금이 요청자에게 돌아갔습니다.', { complete: true })
    case 'expired':
      return build('expired', '기한 만료로 종료', '판정이 아니라 컨트랙트의 기한 규칙으로 종료되었습니다. 실제 분배 금액은 거래 기록에서 확인하세요.', { complete: true })
    case 'disputed':
      return build('disputed', '분쟁 검토 중', '요청자가 분쟁을 제기했습니다. 중재 결정이나 분쟁 기한 전까지 대금은 에스크로에 남습니다.')
  }

  // graded, challenge, settled: from here a verdict is required.
  if (snapshot.passed !== true && snapshot.passed !== false) {
    const error = trustError('indeterminate')
    return build('indeterminate', '미판정: 자동 지급 안 함', error.description, { blockedAt: 3, error })
  }
  if (independence === 'unknown') {
    const error = trustError('unknown')
    return build('blocked', '평가자 독립성 확인 필요', '요청자, 작업자, 평가자를 모두 확인하기 전에는 지급된 것으로 표시하지 않습니다.', { blockedAt: 3, error })
  }
  if (snapshot.passed === false) {
    return build('rejected', '불통과: 자동 지급 안 함', '작업자는 항소 기간 안에 판정을 다시 확인해 달라고 요청할 수 있습니다.', { blockedAt: 3 })
  }
  if (snapshot.status === 'settled') {
    return build('paid', '지급 완료', '독립 평가자의 통과 판정에 따라 정산되었습니다.', { complete: true })
  }
  return build('in_progress', '통과: 정산 대기 중', '이의제기 절차가 끝나고 정산되기 전까지는 지급 완료가 아닙니다.')
}

/* ── Mandates ────────────────────────────────────────────────────────── */

export const TOOL_TIERS = [
  { tier: 0, label: '읽기', description: '검색, 조회처럼 아무것도 바꾸지 않는 도구' },
  { tier: 1, label: '초안 작성', description: '초안, 분석처럼 되돌릴 수 있는 도구' },
  { tier: 2, label: '외부 변경', description: '파일 수정, 메시지 전송처럼 밖에 영향을 주는 도구' },
  { tier: 3, label: '고위험', description: '되돌리기 어려워 실행할 때마다 확인이 필요한 도구' },
] as const

export type ToolTier = 0 | 1 | 2 | 3

export const HARD_BLOCKED_SCOPES = ['credentials', 'payment'] as const

export type MandateInput = {
  /** Decimal strings are preferred; floats lose precision before they arrive. */
  perTransactionUsdc: unknown
  dailyUsdc: unknown
  maxToolTier: unknown
  /** ISO 8601 with a zone, or epoch milliseconds. */
  expiresAt: unknown
  revoked?: boolean
}

export type MandateField = 'perTransactionUsdc' | 'dailyUsdc' | 'maxToolTier' | 'expiresAt'

export type MandateSummary =
  | {
      ok: true
      status: 'active' | 'expired' | 'revoked'
      perTransaction: string
      daily: string
      tools: string
      expires: string
      sentence: string
    }
  | { ok: false; errors: Partial<Record<MandateField, string>> }

/** USDC has six decimals. Integer micro-units, so limits never round. */
export function parseUsdc(value: unknown): bigint | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const match = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(String(value).trim())
  if (!match) return null
  return BigInt(match[1]) * BigInt(1_000_000) + BigInt((match[2] ?? '').padEnd(6, '0'))
}

export function formatUsdc(micros: bigint): string {
  const digits = micros.toString().padStart(7, '0')
  const whole = digits.slice(0, -6).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = digits.slice(-6).replace(/0+$/, '')
  return `${whole}${fraction ? `.${fraction}` : ''} USDC`
}

function parseTime(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? value : null
  // Without a zone the same string means different instants on two machines.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return null
  const ms = Date.parse(value.trim())
  return Number.isFinite(ms) ? ms : null
}

/** Fixed to Korean time so server and browser render the same text. */
export function formatKst(ms: number): string {
  const d = new Date(ms + 9 * 3_600_000)
  if (!Number.isFinite(d.getTime())) return '알 수 없음'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}. ${d.getUTCMonth() + 1}. ${d.getUTCDate()}. ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} (한국 시간)`
}

export function summarizeMandate(input: MandateInput, nowMs: number): MandateSummary {
  const errors: Partial<Record<MandateField, string>> = {}
  const perTransaction = parseUsdc(input?.perTransactionUsdc)
  const daily = parseUsdc(input?.dailyUsdc)
  const expiresAt = parseTime(input?.expiresAt)
  const tier = TOOL_TIERS.find((t) => t.tier === input?.maxToolTier)

  const amountHint = '0보다 큰 금액을 소수점 여섯 자리 이내로 입력하세요.'
  if (perTransaction === null || perTransaction <= BigInt(0)) errors.perTransactionUsdc = amountHint
  if (daily === null || daily <= BigInt(0)) errors.dailyUsdc = amountHint
  else if (perTransaction !== null && daily < perTransaction) errors.dailyUsdc = '일일 상한은 건별 상한보다 작을 수 없습니다.'
  if (!tier) errors.maxToolTier = '도구 등급을 0에서 3 사이로 선택하세요.'
  if (expiresAt === null) errors.expiresAt = '만료 시각을 확인할 수 없습니다.'

  if (Object.keys(errors).length > 0 || perTransaction === null || daily === null || expiresAt === null || !tier) {
    return { ok: false, errors }
  }
  const tools = tier.tier === 0 ? `Tier 0 (${tier.label})` : `Tier 0~${tier.tier} (${tier.label}까지)`
  const expires = formatKst(expiresAt)
  return {
    ok: true,
    status: input.revoked ? 'revoked' : expiresAt <= nowMs ? 'expired' : 'active',
    perTransaction: formatUsdc(perTransaction),
    daily: formatUsdc(daily),
    tools,
    expires,
    sentence: `한 건에 최대 ${formatUsdc(perTransaction)}, 하루 최대 ${formatUsdc(daily)}까지 ${tools} 도구를 ${expires}까지 맡깁니다.`,
  }
}

/* ── Receipts ────────────────────────────────────────────────────────── */

export const MAX_RECEIPT_CHARS = 64_000

export type ReceiptFields = {
  requestId: string
  reqHash: string
  nonce: string
  signer: string
  signature: string
  issuedAtMs: number | null
}

export type ReceiptPrevalidation =
  | { ok: true; receipt: Record<string, unknown>; fields: ReceiptFields; warnings: string[] }
  | { ok: false; error: TrustErrorView; problems: string[] }

function readString(source: Record<string, unknown>, names: string[]): string {
  for (const name of names) {
    const value = source[name]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** 64 bytes, as hex, base64 or base64url, with an optional `ed25519:` tag. */
function looksLikeEd25519Signature(value: string): boolean {
  const raw = value.replace(/^ed25519:/i, '')
  return /^(0x)?[0-9a-f]{128}$/i.test(raw) || /^[A-Za-z0-9+/_-]{86}(==)?$/.test(raw)
}

/** 32 bytes, as hex, base64 or base64url, with an optional `sha256:` tag. */
function looksLikeHash(value: string): boolean {
  const raw = value.replace(/^sha-?256[:-]/i, '')
  return /^(0x)?[0-9a-f]{64}$/i.test(raw) || /^[A-Za-z0-9+/_-]{43}=?$/.test(raw)
}

/** Shape only. `ok: true` means "worth sending to a verifier", not "valid". */
export function prevalidateReceipt(raw: unknown, nowMs: number): ReceiptPrevalidation {
  const fail = (code: TrustErrorCode, ...problems: string[]): ReceiptPrevalidation => ({ ok: false, error: trustError(code), problems })

  if (typeof raw !== 'string' || !raw.trim()) return fail('malformed_receipt', '영수증 JSON을 붙여넣으세요.')
  if (raw.length > MAX_RECEIPT_CHARS) return fail('malformed_receipt', '영수증이 너무 큽니다. 영수증 하나만 붙여넣으세요.')

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fail('malformed_receipt', 'JSON으로 읽을 수 없습니다. 괄호와 따옴표가 빠지지 않았는지 확인하세요.')
  }
  if (isRecord(parsed) && isRecord(parsed.receipt)) parsed = parsed.receipt
  if (!isRecord(parsed)) return fail('malformed_receipt', '영수증은 { }로 감싼 JSON 객체 하나여야 합니다.')

  const receipt = parsed
  const signature = isRecord(receipt.signature)
    ? readString(receipt.signature, ['value', 'signature', 'sig'])
    : readString(receipt, ['signature', 'sig'])
  if (!signature) return fail('missing_signature', 'signature 항목이 없습니다.')

  const fields = {
    requestId: readString(receipt, ['requestId', 'request_id']),
    reqHash: readString(receipt, ['reqHash', 'req_hash']),
    nonce: readString(receipt, ['nonce']),
    signer: readString(receipt, ['signer', 'publicKey', 'public_key', 'keyId', 'kid']),
  }
  const problems: string[] = (['requestId', 'reqHash', 'nonce', 'signer'] as const)
    .filter((name) => !fields[name])
    .map((name) => `${name} 항목이 없습니다.`)
  if (fields.reqHash && !looksLikeHash(fields.reqHash)) problems.push('reqHash가 256비트 해시 형식이 아닙니다.')
  if (!looksLikeEd25519Signature(signature)) problems.push('signature가 Ed25519 서명 형식이 아닙니다.')

  const stamp = receipt.issuedAt ?? receipt.issued_at ?? receipt.timestamp ?? receipt.ts
  // Epoch seconds and milliseconds are both common; 1e11 separates them.
  const issuedAtMs = parseTime(typeof stamp === 'number' && Math.abs(stamp) < 1e11 ? stamp * 1000 : stamp)
  if (stamp !== undefined && issuedAtMs === null) problems.push('발급 시각을 읽을 수 없습니다.')
  if (problems.length > 0) return fail('malformed_receipt', ...problems)

  // The ±300s rule is for live requests. A receipt is a record, so an old one
  // is normal; one from the future is not.
  if (issuedAtMs !== null && issuedAtMs - nowMs > CLOCK_SKEW_SECONDS * 1000) {
    return fail('clock_skew', '영수증의 발급 시각이 현재보다 미래입니다.')
  }
  return {
    ok: true,
    receipt,
    fields: { ...fields, signature, issuedAtMs },
    warnings: issuedAtMs === null ? ['발급 시각이 없어 언제 만들어졌는지 확인할 수 없습니다.'] : [],
  }
}

export type ReceiptExpectation = Partial<Record<'requestId' | 'reqHash' | 'nonce', string>>

export type Correlation = { state: 'matched' | 'mismatched' | 'not_checked'; mismatched: string[]; checked: string[] }

/** Compares with the reader's own request. A blank expectation is not a match. */
export function correlateReceipt(fields: ReceiptFields, expected: ReceiptExpectation): Correlation {
  const checked = (['requestId', 'reqHash', 'nonce'] as const).filter((name) => expected[name]?.trim())
  const mismatched = checked.filter((name) => expected[name]?.trim() !== fields[name])
  return { state: mismatched.length ? 'mismatched' : checked.length === 3 ? 'matched' : 'not_checked', mismatched, checked }
}

export type VerifyOutcome = { state: 'verified'; signer: string } | { state: 'rejected' | 'unverified'; error: TrustErrorView }

/**
 * Reads a `POST /api/receipts/verify` response. Only an explicit
 * `verified: true` or `valid: true`, with nothing contradicting it, counts. A
 * bare 200 or `ok: true` does not: that can mean only "request handled".
 */
export function interpretVerifyResponse(httpStatus: number, body: unknown, fields: ReceiptFields): VerifyOutcome {
  if (httpStatus === 404 || httpStatus === 405 || httpStatus === 429 || httpStatus >= 500) {
    return { state: 'unverified', error: trustError('verifier_unavailable') }
  }
  if (!isRecord(body)) return { state: 'unverified', error: trustError('verifier_unavailable') }

  const flags = [body.verified, body.valid, body.ok].filter((flag) => flag !== undefined)
  const approved = body.verified === true || body.valid === true
  const okStatus = httpStatus >= 200 && httpStatus < 300
  if (!okStatus || !approved || flags.some((flag) => flag !== true) || body.error) {
    const error = classifyTrustError(body)
    const denied = body.verified === false || body.valid === false
    return { state: 'rejected', error: error.code === 'unknown' && denied ? trustError('invalid_signature') : error }
  }

  const echo = isRecord(body.receipt) ? { ...body.receipt, ...body } : body
  for (const name of ['requestId', 'reqHash', 'nonce'] as const) {
    if (echo[name] !== undefined && echo[name] !== fields[name]) return { state: 'rejected', error: trustError('correlation_mismatch') }
  }
  if (echo.signer !== undefined && echo.signer !== fields.signer) return { state: 'rejected', error: trustError('invalid_signature') }
  return { state: 'verified', signer: fields.signer }
}
