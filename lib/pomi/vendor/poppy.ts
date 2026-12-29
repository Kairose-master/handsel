// Vendored from https://github.com/YUINO-INC/pomi-a2a (src/poppy.ts), commit e3e8fe98e3133a1075c725a89f1628bbf31df835.
// Copyright 2026 YUINO Inc. Apache-2.0, see ./LICENSE. Modified for Handsel: see /NOTICE.
/**
 * Poppy 1.0 (Personal Agent Protocol) discovery, 2-tier cryptographic request verifier,
 * local test operator signer, and conversation wire types.
 * Wire-compatible with Pomi `server/src/a2a/poppy/{company,identity,conversation}.ts`.
 */
import type { KeyObject } from "node:crypto";
import {
  generateEs256KeyPair,
  importPublicEcJwk,
  jwkThumbprint,
  parseCompactJws,
  randomId,
  signCompactJws,
  type Es256KeyPair,
  type PublicEcJwk,
  type PublishedEcJwk,
} from "./jws";

export const POPPY_VERSION = "1.0" as const;
export const POPPY_CLIENT_PATH = "/api/a2a/poppy/client.json" as const;
export const POPPY_KEYS_PATH = "/api/a2a/poppy/keys.json" as const;
export const POMI_POPPY_CLIENT_ID = "https://pomi.to/api/a2a/poppy/client.json" as const;
export const POMI_POPPY_JWKS_URI = "https://pomi.to/api/a2a/poppy/keys.json" as const;

export const POPPY_DEFAULT_DELEGATION_SECONDS = 6 * 3_600;
export const POPPY_MAX_DELEGATION_SECONDS = 24 * 3_600;
export const POPPY_DEFAULT_CLOCK_SKEW_SECONDS = 60;
export const POPPY_DEFAULT_MAX_SESSION_AGE_SECONDS = 300;

export interface PoppyDiscoveryProtocol {
  type: "poppy";
  access: "public" | "signed_in";
  endpoint: string;
}

export interface PoppyDiscoveryDocument {
  protocol_version: typeof POPPY_VERSION;
  organization: {
    name: string;
    domain: string;
  };
  agent: {
    protocols: PoppyDiscoveryProtocol[];
  };
  auth?: {
    issuer: string;
  };
}

export interface PoppyMessageRequest {
  id: string;
  message: {
    author: { type: "agent" };
    text: string;
    context?: { locale?: string };
  };
}

export interface PoppyConversationAck {
  conversation_id: string;
}

export type PoppyResponder = "agent" | "human";
export type PoppyHandoffState = "none" | "requested" | "connected";

export type PoppyEvent =
  | {
      id: string;
      type: "message";
      message: {
        id?: string;
        role: "assistant" | "user";
        author: { type: "agent" | "human"; name?: string };
        text: string;
        data?: Record<string, unknown>;
      };
    }
  | {
      id: string;
      type: "state";
      handoff: PoppyHandoffState;
      closed: boolean;
    }
  | {
      id: string;
      type: "authorization";
    }
  | {
      id: string;
      type: "user_requested";
    };

export interface PoppyEventsResponse {
  events: PoppyEvent[];
  cursor: string | null;
  has_more: boolean;
  working: boolean;
  responder: PoppyResponder;
  handoff: PoppyHandoffState;
  closed: boolean;
}

export type PoppyErrorCode =
  | "invalid_request"
  | "invalid_session"
  | "session_ended"
  | "request_id_conflict"
  | "conversation_not_found"
  | "conversation_closed"
  | "invalid_cursor"
  | "cursor_expired"
  | "version_unsupported";

export type PoppyVerificationFailureCode =
  | "version_unsupported"
  | "missing_session"
  | "invalid_session"
  | "invalid_delegation"
  | "unknown_operator_key"
  | "invalid_signature"
  | "audience_mismatch"
  | "method_mismatch"
  | "url_mismatch"
  | "expired"
  | "replay_detected";

export interface VerifiedPoppySession {
  issuer: string;
  audience: string;
  sessionId: string;
  subject: string;
  jti: string;
  issuedAt: number;
  delegationExpiresAt: number;
}

export type PoppyVerificationResult =
  | { ok: true; session: VerifiedPoppySession }
  | { ok: false; code: PoppyVerificationFailureCode; detail: string };

export type OperatorKeyResolver = (issuer: string, kid: string) => Promise<KeyObject | null> | KeyObject | null;
export type JtiConsumer = (key: string, expiresAtMs: number) => Promise<boolean> | boolean;

export interface VerifyPoppyRequestInput {
  headers: Record<string, string | string[] | undefined>;
  method: "GET" | "POST";
  /** Full request URL as received by the merchant (query string is ignored when matching `htu`). */
  url: string;
  /** Merchant identifier (`https://<domain>` or OAuth issuer URL). */
  expectedAudience: string;
  /** Resolves the operator's P-256 public key for `(iss, kid)` from `jwks_uri`. */
  resolveOperatorKey: OperatorKeyResolver;
  /** Optional single-use `jti` replay protection hook. */
  consumeJti?: JtiConsumer;
  /** Optional allowlist of accepted operator `client_id` issuers. */
  allowedIssuers?: readonly string[];
  nowMs?: number;
  clockSkewSeconds?: number;
  maxSessionAgeSeconds?: number;
}

/** Builds a valid `/.well-known/poppy.json` discovery document for a merchant domain. */
export function buildPoppyDiscovery(input: {
  organizationName: string;
  domain: string;
  endpoint: string;
  issuer?: string;
}): PoppyDiscoveryDocument {
  const domain = input.domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!domain) throw new TypeError("domain is required");
  return {
    protocol_version: POPPY_VERSION,
    organization: {
      name: input.organizationName.trim(),
      domain,
    },
    agent: {
      protocols: [
        {
          type: "poppy",
          access: "public",
          endpoint: input.endpoint,
        },
      ],
    },
    ...(input.issuer ? { auth: { issuer: input.issuer } } : {}),
  };
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue;
    return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function isSupportedPoppyMajor(version: string | undefined): boolean {
  if (!version) return false;
  const parts = version.trim().split(".");
  if (parts.length !== 2) return false;
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  return major === 1 && Number.isInteger(minor) && minor >= 0 && `${major}.${minor}` === version.trim();
}

/** Verifies a 2-tier Poppy 1.0 request (`poppy-version`, `poppy_dlg`, `poppy-session`, `htu`, `htm`, `aud`, replay). */
export async function verifyPoppyRequest(input: VerifyPoppyRequestInput): Promise<PoppyVerificationResult> {
  const fail = (code: PoppyVerificationFailureCode, detail: string): PoppyVerificationResult => ({
    ok: false,
    code,
    detail,
  });

  const version = readHeader(input.headers, "poppy-version");
  if (!isSupportedPoppyMajor(version)) {
    return fail("version_unsupported", "Missing or unsupported poppy-version header (expected 1.x)");
  }

  const rawSession = readHeader(input.headers, "poppy-session");
  if (!rawSession) {
    return fail("missing_session", "Missing poppy-session header");
  }

  const sessionJws = parseCompactJws(rawSession.trim());
  if (!sessionJws || !sessionJws.payload || sessionJws.header.typ !== "poppy-session+jwt") {
    return fail("invalid_session", "Malformed poppy-session ES256 JWT");
  }

  const rawDelegation = sessionJws.header.poppy_dlg;
  if (typeof rawDelegation !== "string" || !rawDelegation) {
    return fail("invalid_delegation", "Missing poppy_dlg delegation JWT in session header");
  }

  const delegationJws = parseCompactJws(rawDelegation);
  if (!delegationJws || !delegationJws.payload || delegationJws.header.typ !== "poppy-delegation+jwt") {
    return fail("invalid_delegation", "Malformed poppy_dlg ES256 JWT");
  }

  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1_000);
  const skew = input.clockSkewSeconds ?? POPPY_DEFAULT_CLOCK_SKEW_SECONDS;
  const maxAge = input.maxSessionAgeSeconds ?? POPPY_DEFAULT_MAX_SESSION_AGE_SECONDS;

  const dlg = delegationJws.payload;
  const iss = typeof dlg.iss === "string" ? dlg.iss : "";
  const dlgIat = typeof dlg.iat === "number" ? dlg.iat : NaN;
  const dlgExp = typeof dlg.exp === "number" ? dlg.exp : NaN;
  if (!iss || !Number.isFinite(dlgIat) || !Number.isFinite(dlgExp)) {
    return fail("invalid_delegation", "Delegation missing iss, iat, or exp");
  }
  if (input.allowedIssuers && !input.allowedIssuers.includes(iss)) {
    return fail("unknown_operator_key", `Operator issuer not allowed: ${iss}`);
  }
  if (dlgExp <= dlgIat || dlgExp - dlgIat > POPPY_MAX_DELEGATION_SECONDS) {
    return fail("invalid_delegation", "Delegation lifetime exceeds Poppy 24-hour maximum");
  }
  if (dlgIat > nowSec + skew || dlgExp <= nowSec - skew) {
    return fail("expired", "Delegation token is expired or not yet valid");
  }

  const cnf = dlg.cnf && typeof dlg.cnf === "object" ? (dlg.cnf as Record<string, unknown>) : null;
  const delegatedKey = importPublicEcJwk(cnf?.jwk);
  if (!delegatedKey) {
    return fail("invalid_delegation", "Delegation cnf.jwk is not a valid P-256 public key");
  }

  const operatorKey = await input.resolveOperatorKey(iss, delegationJws.header.kid);
  if (!operatorKey) {
    return fail("unknown_operator_key", `No operator key found for kid ${delegationJws.header.kid}`);
  }
  if (!delegationJws.verify(operatorKey)) {
    return fail("invalid_signature", "Delegation JWT signature failed operator key verification");
  }

  const delegatedThumbprint = jwkThumbprint(delegatedKey.jwk);
  if (sessionJws.header.kid !== delegatedThumbprint) {
    return fail("invalid_signature", "Session header kid does not match delegated cnf.jwk thumbprint");
  }
  if (!sessionJws.verify(delegatedKey.key)) {
    return fail("invalid_signature", "Session JWT signature failed delegated key verification");
  }

  const claims = sessionJws.payload;
  if (claims.iss !== iss) {
    return fail("invalid_session", "Session iss does not match delegation iss");
  }
  if (claims.aud !== input.expectedAudience) {
    return fail("audience_mismatch", `Expected aud ${input.expectedAudience}`);
  }
  if (claims.htm !== input.method) {
    return fail("method_mismatch", `Expected htm ${input.method}`);
  }

  let expectedHtu: string;
  try {
    const parsed = new URL(input.url);
    expectedHtu = `${parsed.origin}${parsed.pathname}`;
  } catch {
    return fail("url_mismatch", "Invalid merchant request URL");
  }
  if (claims.htu !== expectedHtu) {
    return fail("url_mismatch", `Expected htu ${expectedHtu}`);
  }

  const sid = typeof claims.sid === "string" ? claims.sid : "";
  const sub = typeof claims.sub === "string" ? claims.sub : "";
  const jti = typeof claims.jti === "string" ? claims.jti : "";
  const iat = typeof claims.iat === "number" ? claims.iat : NaN;
  if (!sid || !sub || !jti || !Number.isFinite(iat)) {
    return fail("invalid_session", "Session JWT missing sid, sub, jti, or iat");
  }
  if (iat > nowSec + skew || nowSec - iat > maxAge + skew) {
    return fail("expired", "Session JWT iat outside allowed replay window");
  }

  if (input.consumeJti) {
    const replayExpiresMs = (iat + maxAge + skew) * 1_000;
    const fresh = await input.consumeJti(`${iss}:${jti}`, replayExpiresMs);
    if (!fresh) {
      return fail("replay_detected", "Session JWT jti has already been used");
    }
  }

  return {
    ok: true,
    session: {
      issuer: iss,
      audience: input.expectedAudience,
      sessionId: sid,
      subject: sub,
      jti,
      issuedAt: iat,
      delegationExpiresAt: dlgExp,
    },
  };
}

/** Creates an HTTP-backed JWKS resolver that fetches an operator's `client.json` and `jwks_uri`. */
export function createOperatorJwksResolver(options?: {
  fetchFn?: typeof fetch;
  cacheTtlMs?: number;
  allowInsecureLocalhost?: boolean;
}): OperatorKeyResolver {
  const fetchFn = options?.fetchFn ?? fetch;
  const ttlMs = options?.cacheTtlMs ?? 5 * 60_000;
  const allowLocal = options?.allowInsecureLocalhost ?? false;
  const cache = new Map<string, { expiresAt: number; keys: Map<string, KeyObject> }>();

  const isAllowedUrl = (raw: string): URL | null => {
    try {
      const u = new URL(raw);
      if (u.protocol === "https:") return u;
      if (allowLocal && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) {
        return u;
      }
      return null;
    } catch {
      return null;
    }
  };

  async function loadKeys(issuer: string): Promise<Map<string, KeyObject>> {
    const clientUrl = isAllowedUrl(issuer);
    if (!clientUrl) return new Map();
    const metaRes = await fetchFn(clientUrl.href, { headers: { accept: "application/json" } });
    if (!metaRes.ok) return new Map();
    const meta = (await metaRes.json()) as Record<string, unknown>;
    if (meta.client_id !== issuer || typeof meta.jwks_uri !== "string") return new Map();
    const jwksUrl = isAllowedUrl(meta.jwks_uri);
    if (!jwksUrl || jwksUrl.origin !== clientUrl.origin) return new Map();

    const jwksRes = await fetchFn(jwksUrl.href, { headers: { accept: "application/json" } });
    if (!jwksRes.ok) return new Map();
    const jwks = (await jwksRes.json()) as Record<string, unknown>;
    const rawKeys = Array.isArray(jwks.keys) ? jwks.keys : [];
    const out = new Map<string, KeyObject>();
    for (const raw of rawKeys.slice(0, 20)) {
      const parsed = importPublicEcJwk(raw);
      if (parsed) out.set(parsed.kid, parsed.key);
    }
    return out;
  }

  return async (issuer: string, kid: string) => {
    const now = Date.now();
    const cached = cache.get(issuer);
    if (cached && cached.expiresAt > now) {
      const hit = cached.keys.get(kid);
      if (hit) return hit;
    }
    const keys = await loadKeys(issuer);
    cache.set(issuer, { expiresAt: now + ttlMs, keys });
    return keys.get(kid) ?? null;
  };
}

export interface PoppyOperator {
  clientId: string;
  jwksUri: string;
  clientDocument: {
    client_id: string;
    client_name: string;
    jwks_uri: string;
    redirect_uris: string[];
    token_endpoint_auth_method: "private_key_jwt";
  };
  jwks: { keys: PublishedEcJwk[] };
  signRequest(input: {
    subject: string;
    audience: string;
    method: "GET" | "POST";
    url: string;
    nowMs?: number;
  }): Record<string, string>;
  endSession(subject: string): void;
}

/**
 * Local Poppy 1.0 operator identity signer matching Pomi's exact 2-tier key delegation model.
 * Intended for local merchant integration tests and reference verification.
 */
export function createPoppyOperator(input: {
  origin: string;
  clientName?: string;
  keyPair?: Es256KeyPair;
  delegationSeconds?: number;
}): PoppyOperator {
  const base = input.origin.replace(/\/+$/, "");
  const keyPair = input.keyPair ?? generateEs256KeyPair();
  const delegationSeconds = Math.min(
    POPPY_MAX_DELEGATION_SECONDS,
    Math.max(300, input.delegationSeconds ?? POPPY_DEFAULT_DELEGATION_SECONDS),
  );
  const clientId = `${base}${POPPY_CLIENT_PATH}`;
  const jwksUri = `${base}${POPPY_KEYS_PATH}`;

  const sessions = new Map<
    string,
    { sid: string; key: KeyObject; kid: string; jwk: PublicEcJwk; delegation: string; expiresAt: number }
  >();

  function getOrCreateSession(subject: string, nowSec: number) {
    const open = sessions.get(subject);
    if (open && open.expiresAt - 120 > nowSec) return open;
    const delegated = generateEs256KeyPair();
    const iat = nowSec - (nowSec % 3_600);
    const exp = iat + delegationSeconds;
    const delegation = signCompactJws(
      { typ: "poppy-delegation+jwt", kid: keyPair.kid },
      { iss: clientId, cnf: { jwk: delegated.jwk }, iat, exp, jti: randomId() },
      keyPair.privateKey,
    );
    const created = {
      sid: randomId(),
      key: delegated.privateKey,
      kid: delegated.kid,
      jwk: delegated.jwk,
      delegation,
      expiresAt: exp,
    };
    sessions.set(subject, created);
    return created;
  }

  return {
    clientId,
    jwksUri,
    clientDocument: {
      client_id: clientId,
      client_name: input.clientName ?? "Pomi",
      jwks_uri: jwksUri,
      redirect_uris: [],
      token_endpoint_auth_method: "private_key_jwt",
    },
    jwks: { keys: [keyPair.publishedJwk] },
    signRequest({ subject, audience, method, url, nowMs }) {
      const nowSec = Math.floor((nowMs ?? Date.now()) / 1_000);
      const session = getOrCreateSession(subject, nowSec);
      const parsed = new URL(url);
      const token = signCompactJws(
        { typ: "poppy-session+jwt", kid: session.kid, poppy_dlg: session.delegation },
        {
          iss: clientId,
          aud: audience,
          sid: session.sid,
          sub: subject,
          htm: method,
          htu: `${parsed.origin}${parsed.pathname}`,
          iat: nowSec,
          jti: randomId(),
        },
        session.key,
      );
      return {
        "poppy-version": POPPY_VERSION,
        "poppy-session": token,
      };
    },
    endSession(subject: string) {
      sessions.delete(subject);
    },
  };
}
