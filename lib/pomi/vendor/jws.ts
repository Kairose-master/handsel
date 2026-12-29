// Vendored from https://github.com/YUINO-INC/pomi-a2a (src/jws.ts), commit e3e8fe98e3133a1075c725a89f1628bbf31df835.
// Copyright 2026 YUINO Inc. Apache-2.0, see ./LICENSE. Modified for Handsel: see /NOTICE.
/**
 * ES256 (P-256) JWK, RFC 7638 thumbprint, and compact JWS/JWT primitives.
 * Zero external dependencies; built exclusively on Node.js native WebCrypto/node:crypto.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

export interface PublicEcJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface PublishedEcJwk extends PublicEcJwk {
  kid: string;
  alg: "ES256";
  use: "sig";
}

export interface PrivateEcJwk extends PublicEcJwk {
  d: string;
  kid?: string;
}

export interface Es256KeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  jwk: PublicEcJwk;
  kid: string;
  publishedJwk: PublishedEcJwk;
  privateJwk: PrivateEcJwk;
}

export interface ParsedJws {
  header: Record<string, unknown> & { alg: "ES256"; kid: string };
  payload: Record<string, unknown> | null;
  rawPayload: string;
  verify(publicKey: KeyObject): boolean;
}

/** Handsel: workerd rejects a KeyObject inside sign/verify options, so the key is passed as a JWK. */
function p1363Key(key: KeyObject) {
  return { key: key.export({ format: "jwk" }), format: "jwk" as const, dsaEncoding: "ieee-p1363" as const };
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeBase64UrlObject(segment: string): Record<string, unknown> | null {
  if (!segment || !BASE64URL_RE.test(segment)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Generates a 128-bit cryptographically random base64url identifier. */
export function randomId(byteLength = 16): string {
  return randomBytes(byteLength).toString("base64url");
}

/** Extracts the minimal P-256 public JWK members from a public or private EC key. */
export function exportPublicJwk(key: KeyObject): PublicEcJwk {
  const pub = key.type === "private" ? createPublicKey(key) : key;
  const exported = pub.export({ format: "jwk" });
  if (
    exported.kty !== "EC" ||
    exported.crv !== "P-256" ||
    typeof exported.x !== "string" ||
    typeof exported.y !== "string"
  ) {
    throw new TypeError("Expected an EC P-256 key");
  }
  return { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
}

/** Computes the RFC 7638 SHA-256 JWK thumbprint for a P-256 public key. */
export function jwkThumbprint(jwk: PublicEcJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash("sha256").update(canonical, "utf8").digest("base64url");
}

/** Generates a fresh P-256 signing key pair with its RFC 7638 key identifier. */
export function generateEs256KeyPair(): Es256KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = exportPublicJwk(publicKey);
  const kid = jwkThumbprint(jwk);
  const exportedPriv = privateKey.export({ format: "jwk" });
  return {
    privateKey,
    publicKey,
    jwk,
    kid,
    publishedJwk: { ...jwk, kid, alg: "ES256", use: "sig" },
    privateJwk: { ...jwk, d: String(exportedPriv.d), kid },
  };
}

/** Imports a private P-256 JWK into a Node KeyObject. */
export function importPrivateEcJwk(jwk: PrivateEcJwk): KeyObject {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y || !jwk.d) {
    throw new TypeError("Invalid P-256 private JWK");
  }
  return createPrivateKey({ key: jwk as never, format: "jwk" });
}

/** Validates and imports a public P-256 JWK from a JWKS or `cnf.jwk` claim. */
export function importPublicEcJwk(raw: unknown): { kid: string; jwk: PublicEcJwk; key: KeyObject } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.kty !== "EC" || rec.crv !== "P-256") return null;
  if (typeof rec.x !== "string" || typeof rec.y !== "string" || !rec.x || !rec.y) return null;
  if (rec.use !== undefined && rec.use !== "sig") return null;
  const jwk: PublicEcJwk = { kty: "EC", crv: "P-256", x: rec.x, y: rec.y };
  const kid = typeof rec.kid === "string" && rec.kid.trim() ? rec.kid : jwkThumbprint(jwk);
  try {
    const key = createPublicKey({ key: jwk as never, format: "jwk" });
    return { kid, jwk, key };
  } catch {
    return null;
  }
}

/** Signs a compact ES256 JWS/JWT using IEEE P1363 raw 64-byte signature encoding. */
export function signCompactJws(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  privateKey: KeyObject,
): string {
  const signingInput = `${encodeBase64UrlJson({ alg: "ES256", ...header })}.${encodeBase64UrlJson(claims)}`;
  const sig = sign("sha256", Buffer.from(signingInput, "utf8"), p1363Key(privateKey)).toString("base64url");
  return `${signingInput}.${sig}`;
}

/** Signs raw payload bytes into a detached ES256 JWS (`protected` header + `signature`). */
export function signDetachedJws(
  header: Record<string, unknown>,
  payloadBytes: Buffer | string,
  privateKey: KeyObject,
): { protected: string; signature: string } {
  const protectedHeader = encodeBase64UrlJson({ alg: "ES256", ...header });
  const encodedPayload = Buffer.isBuffer(payloadBytes)
    ? payloadBytes.toString("base64url")
    : Buffer.from(payloadBytes, "utf8").toString("base64url");
  const signingInput = `${protectedHeader}.${encodedPayload}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), p1363Key(privateKey)).toString("base64url");
  return { protected: protectedHeader, signature };
}

/** Parses a compact 3-segment ES256 JWS and exposes cryptographic verification against a public key. */
export function parseCompactJws(compact: string): ParsedJws | null {
  const parts = compact.split(".");
  if (parts.length !== 3) return null;
  const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];
  if (!BASE64URL_RE.test(rawHeader) || !BASE64URL_RE.test(rawPayload) || !BASE64URL_RE.test(rawSig)) {
    return null;
  }
  const header = decodeBase64UrlObject(rawHeader);
  if (!header || header.alg !== "ES256" || typeof header.kid !== "string" || !header.kid || "crit" in header) {
    return null;
  }
  const payload = decodeBase64UrlObject(rawPayload);
  const signature = Buffer.from(rawSig, "base64url");
  const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`, "utf8");
  return {
    header: header as ParsedJws["header"],
    payload,
    rawPayload,
    verify: (publicKey: KeyObject) => verify("sha256", signingInput, p1363Key(publicKey), signature),
  };
}
