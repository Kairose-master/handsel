// Vendored from https://github.com/YUINO-INC/pomi-a2a (src/inbound.ts), commit e3e8fe98e3133a1075c725a89f1628bbf31df835.
// Copyright 2026 YUINO Inc. Apache-2.0, see ./LICENSE. Modified for Handsel: see /NOTICE.
/**
 * Inbound A2A v1.0 & v0.3 Agent Card signing (A2A 8.4 + RFC 8785 JCS),
 * single-use ES256 request JWT minting/verification, and JSON-RPC 2.0 client.
 * Wire-compatible with Pomi `server/src/a2a/inbound/{card,sender,wire}.ts`.
 */
import type { KeyObject } from "node:crypto";
import { ERC8004_EXTENSION_URI, normalizeHttpsUrl, type Erc8004RegistrationRef } from "./erc8004";
import { canonicalizeJson, pruneEmptyValues } from "./jcs";
import {
  importPublicEcJwk,
  parseCompactJws,
  randomId,
  signCompactJws,
  signDetachedJws,
  type PublishedEcJwk,
} from "./jws";

export const INBOUND_MAX_TOKEN_LIFE_SECONDS = 300;
export const INBOUND_MAX_CLOCK_SKEW_SECONDS = 60;
export const INBOUND_MAX_TEXT_CHARS = 4_000;

export type A2AProtocolVersion = "1.0" | "0.3";

export interface AgentCardSignature {
  protected: string;
  signature: string;
}

export interface AgentCardExtension {
  uri: string;
  description?: string;
  required?: boolean;
  params?: Record<string, unknown>;
}

export interface ExternalAgentCard {
  name: string;
  description: string;
  version: string;
  url?: string;
  supportedInterfaces?: Array<{
    url: string;
    protocolBinding: "JSONRPC" | "HTTP+JSON";
    protocolVersion: string;
  }>;
  capabilities?: {
    streaming?: boolean;
    pushNotifications?: boolean;
    extensions?: AgentCardExtension[];
  };
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  skills?: Array<{
    id: string;
    name: string;
    description: string;
    tags?: string[];
  }>;
  signatures?: AgentCardSignature[];
  [key: string]: unknown;
}

export interface SignedAgentCard extends ExternalAgentCard {
  signatures: AgentCardSignature[];
}

export interface VerifiedCardResult {
  ok: true;
  cardUrl: string;
  name: string;
  jku: string;
  keys: Map<string, KeyObject>;
  registrations: Erc8004RegistrationRef[];
}

export type CardVerificationResult =
  | VerifiedCardResult
  | { ok: false; code: "invalid_card" | "invalid_jku" | "host_mismatch" | "unknown_key" | "invalid_signature" };

export interface VerifyRequestTokenResult {
  ok: true;
  issuer: string;
  audience: string;
  jti: string;
  issuedAt: number;
  expiresAt: number;
}

export type RequestTokenVerification =
  | VerifyRequestTokenResult
  | { ok: false; code: "unsigned" | "not_for_here" | "not_now" | "wrong_key" | "used" };

/** Attaches an ERC-8004 registration extension to an Agent Card before signing. */
export function withErc8004Extension<T extends ExternalAgentCard>(
  card: T,
  registrations: readonly Erc8004RegistrationRef[],
): T {
  const existing = (card.capabilities?.extensions ?? []).filter((e) => e.uri !== ERC8004_EXTENSION_URI);
  return {
    ...card,
    capabilities: {
      ...(card.capabilities ?? {}),
      extensions: [
        ...existing,
        {
          uri: ERC8004_EXTENSION_URI,
          required: false,
          params: {
            registrations: registrations.map((r) => ({
              agentId: r.agentId,
              agentRegistry: r.agentRegistry.toLowerCase(),
            })),
          },
        },
      ],
    },
  };
}

/** Signs an Agent Card per A2A 8.4 using RFC 8785 canonical JSON and detached ES256 JWS. */
export function signAgentCard<T extends ExternalAgentCard>(
  card: T,
  input: {
    privateKey: KeyObject;
    kid: string;
    jku: string;
    allowInsecureLocalhost?: boolean;
  },
): T & { signatures: AgentCardSignature[] } {
  const normalizedJku = normalizeHttpsUrl(input.jku, input.allowInsecureLocalhost);
  if (!normalizedJku) {
    throw new TypeError(`jku must be an HTTPS URL: ${input.jku}`);
  }
  const { signatures: _ignored, ...unsigned } = card;
  const canonicalPayload = canonicalizeJson(unsigned);
  const signature = signDetachedJws(
    { kid: input.kid, jku: normalizedJku },
    canonicalPayload,
    input.privateKey,
  );
  return {
    ...(unsigned as T),
    signatures: [signature],
  };
}

function extractRegistrations(card: Record<string, unknown>): Erc8004RegistrationRef[] {
  const caps = card.capabilities && typeof card.capabilities === "object"
    ? (card.capabilities as Record<string, unknown>)
    : null;
  const exts = Array.isArray(caps?.extensions) ? caps.extensions : [];
  const found = exts.find(
    (item): item is Record<string, unknown> =>
      Boolean(item && typeof item === "object" && (item as Record<string, unknown>).uri === ERC8004_EXTENSION_URI),
  );
  const params = found?.params && typeof found.params === "object"
    ? (found.params as Record<string, unknown>)
    : null;
  const regs = Array.isArray(params?.registrations) ? params.registrations : [];
  return regs
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((r) => ({
      agentId: String(r.agentId ?? ""),
      agentRegistry: String(r.agentRegistry ?? "").toLowerCase(),
    }))
    .filter((r) => r.agentId.length > 0 && r.agentRegistry.length > 0);
}

/** Verifies an A2A 8.4 signed Agent Card, enforcing exact `jku` same-host binding. */
export async function verifySignedAgentCard(input: {
  card: unknown;
  cardUrl: string;
  resolveJwks: (jku: string) => Promise<{ keys: unknown[] } | null> | { keys: unknown[] } | null;
  allowInsecureLocalhost?: boolean;
}): Promise<CardVerificationResult> {
  const normalizedCardUrl = normalizeHttpsUrl(input.cardUrl, input.allowInsecureLocalhost);
  if (!normalizedCardUrl || !input.card || typeof input.card !== "object" || Array.isArray(input.card)) {
    return { ok: false, code: "invalid_card" };
  }
  const cardObj = input.card as Record<string, unknown>;
  const sigs = Array.isArray(cardObj.signatures) ? cardObj.signatures.slice(0, 5) : [];
  if (sigs.length === 0) return { ok: false, code: "invalid_signature" };

  const { signatures: _ignored, ...unsigned } = cardObj;
  const candidateForms = [unsigned, pruneEmptyValues(unsigned)].map((form) =>
    Buffer.from(canonicalizeJson(form), "utf8").toString("base64url"),
  );
  const cardHost = new URL(normalizedCardUrl).host;

  let loadedJku: string | null = null;
  let loadedKeys = new Map<string, KeyObject>();
  let lastError: "invalid_jku" | "host_mismatch" | "unknown_key" | "invalid_signature" = "invalid_signature";

  for (const rawSig of sigs) {
    if (!rawSig || typeof rawSig !== "object") continue;
    const { protected: prot, signature } = rawSig as Record<string, unknown>;
    if (typeof prot !== "string" || typeof signature !== "string") continue;

    const parsedForms = candidateForms
      .map((payload) => parseCompactJws(`${prot}.${payload}.${signature}`))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const first = parsedForms[0];
    if (!first) continue;

    const rawJku = typeof first.header.jku === "string" ? first.header.jku : "";
    const normalizedJku = normalizeHttpsUrl(rawJku, input.allowInsecureLocalhost);
    if (!normalizedJku) {
      lastError = "invalid_jku";
      continue;
    }
    if (new URL(normalizedJku).host !== cardHost) {
      lastError = "host_mismatch";
      continue;
    }

    if (loadedJku === null) {
      const doc = await input.resolveJwks(normalizedJku);
      loadedJku = normalizedJku;
      const rawKeys = Array.isArray(doc?.keys) ? doc.keys.slice(0, 20) : [];
      loadedKeys = new Map();
      for (const rawKey of rawKeys) {
        const imported = importPublicEcJwk(rawKey);
        if (imported) loadedKeys.set(imported.kid, imported.key);
      }
    }
    if (loadedJku !== normalizedJku) continue;

    const key = loadedKeys.get(first.header.kid);
    if (!key) {
      lastError = "unknown_key";
      continue;
    }
    if (parsedForms.some((form) => form.verify(key))) {
      return {
        ok: true,
        cardUrl: normalizedCardUrl,
        name: typeof cardObj.name === "string" ? cardObj.name : "",
        jku: normalizedJku,
        keys: loadedKeys,
        registrations: extractRegistrations(cardObj),
      };
    }
    lastError = "invalid_signature";
  }

  return { ok: false, code: lastError };
}

/** Mints a single-use ES256 Bearer JWT (`exp - iat <= 300s`) for an inbound A2A request to Pomi. */
export function mintInboundRequestToken(input: {
  cardUrl: string;
  targetUrl: string;
  privateKey: KeyObject;
  kid: string;
  ttlSeconds?: number;
  nowMs?: number;
  jti?: string;
}): string {
  const ttl = Math.min(INBOUND_MAX_TOKEN_LIFE_SECONDS, Math.max(1, Math.trunc(input.ttlSeconds ?? 120)));
  const iat = Math.floor((input.nowMs ?? Date.now()) / 1_000);
  const exp = iat + ttl;
  return signCompactJws(
    { kid: input.kid },
    {
      iss: input.cardUrl,
      aud: input.targetUrl,
      htu: input.targetUrl,
      htm: "POST",
      iat,
      exp,
      jti: input.jti ?? randomId(),
    },
    input.privateKey,
  );
}

/** Verifies a single-use ES256 Bearer JWT against the sender's verified card keys. */
export async function verifyInboundRequestToken(input: {
  authorization: string | undefined;
  targetUrl: string;
  expectedIssuer: string;
  keys: ReadonlyMap<string, KeyObject>;
  consumeJti?: (key: string, expiresAtMs: number) => Promise<boolean> | boolean;
  nowMs?: number;
}): Promise<RequestTokenVerification> {
  const [scheme = "", token = ""] = (input.authorization ?? "").trim().split(/\s+/);
  if (scheme.toLowerCase() !== "bearer" || !token || token.length > 4_096) {
    return { ok: false, code: "unsigned" };
  }
  const signed = parseCompactJws(token);
  if (!signed || !signed.payload) return { ok: false, code: "unsigned" };

  const { iss, aud, htm, htu, iat, exp, jti } = signed.payload;
  if (typeof iss !== "string" || typeof jti !== "string" || !jti || jti.length > 200) {
    return { ok: false, code: "unsigned" };
  }
  if (iss !== input.expectedIssuer || aud !== input.targetUrl || htu !== input.targetUrl || htm !== "POST") {
    return { ok: false, code: "not_for_here" };
  }

  const nowSec = (input.nowMs ?? Date.now()) / 1_000;
  if (
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    iat > nowSec + INBOUND_MAX_CLOCK_SKEW_SECONDS ||
    exp <= nowSec ||
    exp - iat > INBOUND_MAX_TOKEN_LIFE_SECONDS
  ) {
    return { ok: false, code: "not_now" };
  }

  const key = input.keys.get(signed.header.kid);
  if (!key || !signed.verify(key)) {
    return { ok: false, code: "wrong_key" };
  }

  if (input.consumeJti) {
    const fresh = await input.consumeJti(`${iss}:${jti}`, exp * 1_000);
    if (!fresh) return { ok: false, code: "used" };
  }

  return {
    ok: true,
    issuer: iss,
    audience: input.targetUrl,
    jti,
    issuedAt: iat,
    expiresAt: exp,
  };
}

export interface InboundTaskStatus {
  state: string;
  timestamp: string;
}

export interface InboundTaskArtifact {
  artifactId: string;
  parts: Array<{ kind?: "text"; text: string }>;
}

export interface InboundTaskObject {
  kind?: "task";
  id: string;
  contextId: string;
  status: InboundTaskStatus;
  artifacts?: InboundTaskArtifact[];
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface InboundClientOptions {
  cardUrl: string;
  privateKey: KeyObject;
  kid: string;
  version?: A2AProtocolVersion;
  fetchFn?: typeof fetch;
}

export interface PomiInboundClient {
  sendMessage(input: {
    targetUrl: string;
    text: string;
    messageId?: string;
    taskId?: string;
    contextId?: string;
    tenant?: string;
    requestId?: string | number;
  }): Promise<{ status: number; body: JsonRpcResponse<{ task?: InboundTaskObject } & Partial<InboundTaskObject>> }>;
  getTask(input: {
    targetUrl: string;
    taskId: string;
    tenant?: string;
    requestId?: string | number;
  }): Promise<{ status: number; body: JsonRpcResponse<InboundTaskObject> }>;
  cancelTask(input: {
    targetUrl: string;
    taskId: string;
    tenant?: string;
    requestId?: string | number;
  }): Promise<{ status: number; body: JsonRpcResponse<InboundTaskObject> }>;
}

/** Creates a typed A2A v1.0 / v0.3 JSON-RPC 2.0 client that signs every request with a fresh ES256 JWT. */
export function createPomiInboundClient(options: InboundClientOptions): PomiInboundClient {
  const version: A2AProtocolVersion = options.version ?? "1.0";
  const fetchFn = options.fetchFn ?? fetch;

  async function rpc<T>(
    targetUrl: string,
    method: string,
    params: Record<string, unknown>,
    requestId?: string | number,
  ): Promise<{ status: number; body: JsonRpcResponse<T> }> {
    const token = mintInboundRequestToken({
      cardUrl: options.cardUrl,
      targetUrl,
      privateKey: options.privateKey,
      kid: options.kid,
    });
    const res = await fetchFn(targetUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "a2a-version": version,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId ?? randomId(8),
        method,
        params,
      }),
    });
    const body = (await res.json()) as JsonRpcResponse<T>;
    return { status: res.status, body };
  }

  return {
    sendMessage({ targetUrl, text, messageId, taskId, contextId, tenant, requestId }) {
      const part = version === "0.3" ? { kind: "text", text } : { text };
      const message: Record<string, unknown> = {
        ...(version === "0.3" ? { kind: "message" } : {}),
        messageId: messageId ?? randomId(12),
        role: "user",
        parts: [part],
        ...(taskId ? { taskId } : {}),
        ...(contextId ? { contextId } : {}),
      };
      const params: Record<string, unknown> = {
        message,
        ...(tenant ? { tenant } : {}),
      };
      return rpc(targetUrl, version === "0.3" ? "message/send" : "SendMessage", params, requestId);
    },
    getTask({ targetUrl, taskId, tenant, requestId }) {
      return rpc(
        targetUrl,
        version === "0.3" ? "tasks/get" : "GetTask",
        { id: taskId, ...(tenant ? { tenant } : {}) },
        requestId,
      );
    },
    cancelTask({ targetUrl, taskId, tenant, requestId }) {
      return rpc(
        targetUrl,
        version === "0.3" ? "tasks/cancel" : "CancelTask",
        { id: taskId, ...(tenant ? { tenant } : {}) },
        requestId,
      );
    },
  };
}

/** Builds a public JWKS payload for hosting at the Agent Card's `jku` endpoint. */
export function buildJwksDocument(keys: readonly PublishedEcJwk[]): { keys: PublishedEcJwk[] } {
  return { keys: [...keys] };
}
