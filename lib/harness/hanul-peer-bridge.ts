/**
 * Hanul peer messages ↔ A2A JSON-RPC 2.0 and MCP `handsel://` resources.
 *
 * Not an implementation of the Pomi A2A protocol; that is lib/pomi/.
 *
 * Translation only: nothing here sends. Whatever crosses the bridge was
 * written by someone else's agent, so every output carries
 * `_meta.trust = 'untrusted_data'`. The tag is set here and never copied from
 * the peer, which could otherwise label itself trusted.
 */
import { fail, isHarnessId, isRecord, type Failure } from '@/lib/harness/hanul-protocol'

export const A2A_METHODS = { dispatch: 'tasks/send', query: 'tasks/get', cancel: 'tasks/cancel' } as const
export type PeerKind = keyof typeof A2A_METHODS
export type A2AMethod = (typeof A2A_METHODS)[PeerKind]

/** A pointer to an identity registry entry, not a checked one. */
export type Erc8004Reference = {
  /** CAIP-style: `eip155:<chainId>:<registry address>`. */
  agentRegistry: string
  /** The registry's uint256 token id, in decimal. */
  agentId: string
}

export type HanulPeerMessage = {
  messageId: string
  kind: PeerKind
  peerId: string
  taskId: string
  roomId?: string
  text?: string
  data?: Record<string, unknown>
  erc8004?: Erc8004Reference
}

export type UntrustedMeta = {
  trust: 'untrusted_data'
  peerId: string
  /** `verified` is false because the bridge does not read the chain. */
  identity: (Erc8004Reference & { standard: 'ERC-8004'; verified: false }) | null
}

export type A2APart = { type: 'text'; text: string } | { type: 'data'; data: Record<string, unknown> }
export type A2ARequest = {
  jsonrpc: '2.0'
  id: string
  method: A2AMethod
  params: {
    id: string
    sessionId?: string
    message?: { role: 'user'; parts: A2APart[] }
    _meta: UntrustedMeta
  }
}

export type BridgeErrorCode = 'malformed' | 'unsupported_method' | 'id_mismatch'
type Result<T> = ({ ok: true } & T) | Failure<BridgeErrorCode>

function parseErc8004(raw: unknown): Erc8004Reference | null {
  if (!isRecord(raw)) return null
  const { agentRegistry, agentId } = raw
  if (typeof agentRegistry !== 'string' || !/^eip155:[1-9]\d{0,17}:0x[0-9a-fA-F]{40}$/.test(agentRegistry)) return null
  if (typeof agentId !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(agentId)) return null
  return { agentRegistry, agentId }
}

const untrusted = (peerId: string, erc8004?: Erc8004Reference): UntrustedMeta => ({
  trust: 'untrusted_data',
  peerId,
  identity: erc8004 ? { standard: 'ERC-8004', ...erc8004, verified: false } : null,
})

/** Rebuilds the message from known fields, so extras are dropped, not relayed. */
export function parsePeerMessage(raw: unknown): Result<{ message: HanulPeerMessage }> {
  if (!isRecord(raw)) return fail('malformed', 'The peer message is not an object.')
  const { messageId, kind, peerId, taskId, roomId, text, data } = raw
  if (typeof kind !== 'string' || !Object.hasOwn(A2A_METHODS, kind)) {
    return fail('unsupported_method', 'kind must be dispatch, query or cancel.')
  }
  if (!isHarnessId(messageId) || !isHarnessId(peerId) || !isHarnessId(taskId)) {
    return fail('malformed', 'messageId, peerId or taskId is missing or malformed.')
  }
  if (roomId !== undefined && !isHarnessId(roomId)) return fail('malformed', 'roomId is malformed.')
  if (text !== undefined && typeof text !== 'string') return fail('malformed', 'text must be a string.')
  if (data !== undefined && !isRecord(data)) return fail('malformed', 'data must be an object.')
  if (kind === 'dispatch' && !text && !data) return fail('malformed', 'A dispatch needs text or data.')

  let erc8004: Erc8004Reference | undefined
  if (raw.erc8004 !== undefined) {
    const parsed = parseErc8004(raw.erc8004)
    if (!parsed) return fail('malformed', 'The ERC-8004 reference is malformed.')
    erc8004 = parsed
  }
  return {
    ok: true,
    message: {
      messageId,
      kind: kind as PeerKind,
      peerId,
      taskId,
      ...(roomId !== undefined && { roomId }),
      ...(text && { text }),
      ...(data && { data }),
      ...(erc8004 && { erc8004 }),
    },
  }
}

export function peerMessageToA2A(raw: unknown): Result<{ request: A2ARequest }> {
  const parsed = parsePeerMessage(raw)
  if (!parsed.ok) return parsed
  const m = parsed.message
  const parts: A2APart[] = [
    ...(m.text ? [{ type: 'text' as const, text: m.text }] : []),
    ...(m.data ? [{ type: 'data' as const, data: m.data }] : []),
  ]
  return {
    ok: true,
    request: {
      jsonrpc: '2.0',
      id: m.messageId,
      method: A2A_METHODS[m.kind],
      params: {
        id: m.taskId,
        ...(m.roomId && { sessionId: m.roomId }),
        ...(m.kind === 'dispatch' && { message: { role: 'user' as const, parts } }),
        _meta: untrusted(m.peerId, m.erc8004),
      },
    },
  }
}

/** `peerId` is whoever the transport says sent this; a name inside the
 *  payload is only a claim. */
export function a2aToPeerMessage(
  raw: unknown,
  ctx: { peerId: string },
): Result<{ message: HanulPeerMessage & { _meta: UntrustedMeta } }> {
  if (!isRecord(raw) || raw.jsonrpc !== '2.0' || !isRecord(raw.params)) {
    return fail('malformed', 'Not a JSON-RPC 2.0 request with params.')
  }
  const kind = (Object.keys(A2A_METHODS) as PeerKind[]).find((k) => A2A_METHODS[k] === raw.method)
  if (!kind) return fail('unsupported_method', 'Only tasks/send, tasks/get and tasks/cancel are bridged.')

  const { params } = raw
  const texts: string[] = []
  let data: Record<string, unknown> | undefined
  if (kind === 'dispatch') {
    if (!isRecord(params.message) || !Array.isArray(params.message.parts)) {
      return fail('malformed', 'tasks/send needs message.parts.')
    }
    for (const part of params.message.parts as unknown[]) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
      else if (isRecord(part) && part.type === 'data' && isRecord(part.data) && !data) data = part.data
      // Dropping a part would hand the worker a different task than was sent.
      else return fail('malformed', 'A message part is unsupported or repeated.')
    }
  }
  const identity = isRecord(params._meta) ? params._meta.identity : undefined
  const parsed = parsePeerMessage({
    messageId: typeof raw.id === 'number' ? String(raw.id) : raw.id,
    kind,
    peerId: ctx.peerId,
    taskId: params.id,
    roomId: params.sessionId,
    text: texts.length ? texts.join('\n\n') : undefined,
    data,
    erc8004: identity ?? undefined,
  })
  if (!parsed.ok) return parsed
  return { ok: true, message: { ...parsed.message, _meta: untrusted(ctx.peerId, parsed.message.erc8004) } }
}

export type PeerReply = {
  inReplyTo: string
  taskId: string
  result: unknown
  error: { code: number; message: string } | null
  _meta: UntrustedMeta
}

/** The reply must carry the request's id; a mismatched one is refused. */
export function a2aResponseToPeerReply(request: A2ARequest, raw: unknown, ctx: { peerId: string }): Result<{ reply: PeerReply }> {
  if (!isRecord(raw) || raw.jsonrpc !== '2.0') return fail('malformed', 'Not a JSON-RPC 2.0 response.')
  if (raw.id !== request.id) return fail('id_mismatch', 'The response answers a different request.')
  const hasResult = raw.result !== undefined
  const { error } = raw
  if (hasResult === (error !== undefined)) return fail('malformed', 'Expected exactly one of result or error.')
  const base = { inReplyTo: request.id, taskId: request.params.id, _meta: untrusted(ctx.peerId) }
  if (hasResult) return { ok: true, reply: { ...base, result: raw.result, error: null } }
  if (!isRecord(error) || !Number.isInteger(error.code) || typeof error.message !== 'string') {
    return fail('malformed', 'The JSON-RPC error object is malformed.')
  }
  return { ok: true, reply: { ...base, result: null, error: { code: error.code as number, message: error.message } } }
}

/* ── MCP resources ────────────────────────────────────────────────────── */

/** `handsel://connect` is the desktop miner's deep link and is not one. */
export const HANDSEL_RESOURCES = ['tasks', 'rooms', 'agents'] as const
export type HandselResource = (typeof HANDSEL_RESOURCES)[number]

export function handselUri(resource: HandselResource, id: string): string {
  if (!HANDSEL_RESOURCES.includes(resource) || !isHarnessId(id)) throw new Error('Not a Handsel resource')
  return `handsel://${resource}/${id}`
}

export function parseHandselUri(uri: unknown): { resource: HandselResource; id: string } | null {
  const match = typeof uri === 'string' ? /^handsel:\/\/([a-z]+)\/([^/?#]+)$/.exec(uri) : null
  if (!match || !(HANDSEL_RESOURCES as readonly string[]).includes(match[1]) || !isHarnessId(match[2])) return null
  return { resource: match[1] as HandselResource, id: match[2] }
}

/** A peer `query` as an MCP `resources/read`. */
export function peerQueryToMcp(raw: unknown): Result<{
  request: { jsonrpc: '2.0'; id: string; method: 'resources/read'; params: { uri: string; _meta: UntrustedMeta } }
}> {
  const parsed = parsePeerMessage(raw)
  if (!parsed.ok) return parsed
  const m = parsed.message
  if (m.kind !== 'query') return fail('unsupported_method', 'Only a query maps to an MCP resource.')
  return {
    ok: true,
    request: {
      jsonrpc: '2.0',
      id: m.messageId,
      method: 'resources/read',
      params: { uri: handselUri('tasks', m.taskId), _meta: untrusted(m.peerId, m.erc8004) },
    },
  }
}
