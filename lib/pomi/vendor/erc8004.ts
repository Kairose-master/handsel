// Vendored from https://github.com/YUINO-INC/pomi-a2a (src/erc8004.ts), commit e3e8fe98e3133a1075c725a89f1628bbf31df835.
// Copyright 2026 YUINO Inc. Apache-2.0, see ./LICENSE. Modified for Handsel: see /NOTICE.
/**
 * ERC-8004 Acorn World Passport registration document builder and bidirectional A2A verifier.
 * Wire-compatible with Pomi `server/src/passport/outside.ts` and `issuer.ts`.
 */

export const ERC8004_EXTENSION_URI = "https://eips.ethereum.org/EIPS/eip-8004" as const;
export const ERC8004_REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1" as const;

export interface Erc8004RegistrationRef {
  agentId: number | string;
  agentRegistry: string;
}

export interface Erc8004ServiceEntry {
  name: string;
  endpoint: string;
}

export interface Erc8004RegistrationDocument {
  type: typeof ERC8004_REGISTRATION_TYPE;
  name: string;
  description: string;
  image?: string;
  active: boolean;
  services: Erc8004ServiceEntry[];
  registrations: Erc8004RegistrationRef[];
}

export interface ParsedAgentRegistry {
  chainId: number;
  contract: string;
  normalized: string;
}

const REGISTRY_RE = /^eip155:([1-9][0-9]*):(0x[0-9a-fA-F]{40})$/;
const UINT_RE = /^(?:0|[1-9][0-9]*)$/;

/** Parses a CAIP-10 EVM registry string (`eip155:<chainId>:<0x40hex>`). */
export function parseAgentRegistry(raw: string): ParsedAgentRegistry | null {
  const m = REGISTRY_RE.exec(raw.trim());
  if (!m) return null;
  const chainId = Number(m[1]);
  if (!Number.isSafeInteger(chainId)) return null;
  const contract = m[2]!.toLowerCase();
  return { chainId, contract, normalized: `eip155:${chainId}:${contract}` };
}

/** Normalizes an HTTPS endpoint URL for exact bidirectional comparison. */
export function normalizeHttpsUrl(raw: string, allowInsecureLocalhost = false): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password) return null;
    if (u.protocol === "https:") return u.href;
    if (allowInsecureLocalhost && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) {
      return u.href;
    }
    return null;
  } catch {
    return null;
  }
}

export interface BuildRegistrationDocumentInput {
  name: string;
  description: string;
  cardUrl: string;
  agentId: number | string;
  agentRegistry: string;
  image?: string;
  webUrl?: string;
}

/** Builds a standards-compliant `eip-8004#registration-v1` document pointing back to an A2A Agent Card. */
export function buildRegistrationDocument(input: BuildRegistrationDocumentInput): Erc8004RegistrationDocument {
  const parsed = parseAgentRegistry(input.agentRegistry);
  if (!parsed) throw new TypeError(`Invalid ERC-8004 agentRegistry: ${input.agentRegistry}`);
  const idStr = String(input.agentId).trim();
  if (!UINT_RE.test(idStr)) throw new TypeError(`Invalid ERC-8004 agentId: ${input.agentId}`);

  const services: Erc8004ServiceEntry[] = [{ name: "A2A", endpoint: input.cardUrl }];
  if (input.webUrl) services.push({ name: "web", endpoint: input.webUrl });

  return {
    type: ERC8004_REGISTRATION_TYPE,
    name: input.name,
    description: input.description,
    ...(input.image ? { image: input.image } : {}),
    active: true,
    services,
    registrations: [
      {
        agentId: Number.isSafeInteger(Number(idStr)) ? Number(idStr) : idStr,
        agentRegistry: parsed.normalized,
      },
    ],
  };
}

export interface BidirectionalCheckInput {
  registrationDoc: unknown;
  agentId: number | string;
  agentRegistry: string;
  cardUrl: string;
  allowInsecureLocalhost?: boolean;
}

/**
 * Verifies the bidirectional ERC-8004 link:
 * 1. The registration document has `type === eip-8004#registration-v1` and `active !== false`.
 * 2. If `registrations` is present, it names `(agentId, agentRegistry)`.
 * 3. `services` contains an `A2A` entry whose normalized URL matches `cardUrl`.
 */
export function verifyBidirectionalRegistration(input: BidirectionalCheckInput): boolean {
  const parsed = parseAgentRegistry(input.agentRegistry);
  const idStr = String(input.agentId).trim();
  const expectedCard = normalizeHttpsUrl(input.cardUrl, input.allowInsecureLocalhost);
  if (!parsed || !UINT_RE.test(idStr) || !expectedCard) return false;
  if (!input.registrationDoc || typeof input.registrationDoc !== "object" || Array.isArray(input.registrationDoc)) {
    return false;
  }

  const doc = input.registrationDoc as Record<string, unknown>;
  if (doc.type !== ERC8004_REGISTRATION_TYPE || doc.active === false) return false;

  const regs = Array.isArray(doc.registrations)
    ? doc.registrations.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    : [];
  if (regs.length > 0) {
    const expectedBigInt = BigInt(idStr).toString();
    const matchedReg = regs.some((r) => {
      const candidateId = String(r.agentId ?? "").trim();
      return (
        UINT_RE.test(candidateId) &&
        BigInt(candidateId).toString() === expectedBigInt &&
        String(r.agentRegistry ?? "").trim().toLowerCase() === parsed.normalized
      );
    });
    if (!matchedReg) return false;
  }

  const services = Array.isArray(doc.services)
    ? doc.services.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    : [];
  return services.some((svc) => {
    if (String(svc.name ?? "").toUpperCase() !== "A2A") return false;
    const candidate = normalizeHttpsUrl(String(svc.endpoint ?? ""), input.allowInsecureLocalhost);
    return candidate !== null && candidate === expectedCard;
  });
}
