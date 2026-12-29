/**
 * A2A Agent Card + ERC-8004 bidirectional binding. No sessions, no database.
 *
 * "Bidirectional" means two independent claims agree:
 *   card  → token : the card names (chainId, registry, tokenId, domain), and
 *                   `bindingHash` commits to exactly that tuple.
 *   token → card  : the registry's `agentURI(tokenId)` is this card's URL.
 *
 * Anyone can write the first half, so it is never enough to set `verified`.
 * Only `resolveErc8004Binding`, which reads the registry, can do that, and
 * every way of not knowing (unconfigured, unregistered, RPC down, different
 * URI) resolves to `verified: false`.
 */
import { keccak256, toBytes, isAddress, type Address } from 'viem'
import { canonicalJson } from '@/lib/attestation'
import { CHAIN } from '@/lib/onchain/config'
import { absoluteUrl } from '@/lib/origin'
import { a2aPublicKey } from './tasks'

export const AGENT_CARD_VERSION = '1.0.0'
export const A2A_INPUT_MODES = ['text/plain', 'application/json']
export const A2A_OUTPUT_MODES = ['text/plain', 'application/json']

const REGISTRY_READ_TIMEOUT_MS = 2_500

export type AgentSkill = { id: string; name: string; description: string; tags: string[] }

export type Erc8004Binding = {
  chainId: number
  identityRegistry: Address | null
  /** Decimal string: registry ids are uint256 and do not fit a JS number. */
  tokenId: string | null
  /** Lowercase host, including a non-default port. */
  domain: string
  bindingHash: `0x${string}` | null
  /** The registry was read and points back at this card. A claim to a third
   *  party, who should repeat the read rather than trust it. */
  verified: boolean
}

export type AgentCard = {
  name: string
  description: string
  url: string
  version: string
  capabilities: { streaming: boolean; pushNotifications: boolean; stateTransitionHistory: boolean }
  skills: AgentSkill[]
  defaultInputModes: string[]
  defaultOutputModes: string[]
  authentication: { schemes: string[] }
  handsel: {
    stateless: true
    escrowModes: ['hash_commit_reveal', 'independent_evaluator']
    receiptAlgorithm: 'Ed25519'
    /** base64url raw key that verifies task state tokens; null when unset. */
    receiptPublicKey: string | null
  }
  erc8004: Erc8004Binding
}

type BindingTuple = { chainId: number; identityRegistry: string; tokenId: string; domain: string }

export function computeBindingHash(t: BindingTuple): `0x${string}` {
  return keccak256(
    toBytes(
      canonicalJson({
        schema: 'handsel.erc8004-binding.v1',
        chainId: t.chainId,
        identityRegistry: t.identityRegistry.toLowerCase(),
        tokenId: t.tokenId,
        domain: t.domain.toLowerCase(),
      }),
    ),
  )
}

/** Canonical positive decimal id, or null. Registry ids start at 1. */
function normaliseTokenId(id: unknown): string | null {
  if (typeof id === 'number' && !Number.isSafeInteger(id)) return null
  if (typeof id !== 'number' && typeof id !== 'bigint' && typeof id !== 'string') return null
  const text = String(id)
  return /^[1-9]\d{0,77}$/.test(text) ? text : null
}

export function buildErc8004Binding(input: {
  chainId: number
  identityRegistry: string | null | undefined
  tokenId: string | number | bigint | null | undefined
  domain: string
  /** Result of an actual registry read. */
  registryPointsBack: boolean
}): Erc8004Binding {
  const identityRegistry =
    input.identityRegistry && isAddress(input.identityRegistry, { strict: false }) ? input.identityRegistry : null
  const tokenId = normaliseTokenId(input.tokenId)
  const domain = input.domain.toLowerCase()
  const complete = identityRegistry !== null && tokenId !== null
  return {
    chainId: input.chainId,
    identityRegistry,
    tokenId,
    domain,
    bindingHash: complete ? computeBindingHash({ chainId: input.chainId, identityRegistry, tokenId, domain }) : null,
    verified: complete && input.registryPointsBack,
  }
}

const AGENT_URI_ABI = [
  {
    type: 'function',
    name: 'agentURI',
    stateMutability: 'view',
    inputs: [{ name: 'agentId', type: 'uint256' }],
    outputs: [{ type: 'string' }],
  },
] as const

export type AgentUriReader = (registry: Address, tokenId: bigint) => Promise<string>

const readAgentUri: AgentUriReader = async (address, tokenId) => {
  const { publicClient } = await import('@/lib/onchain/clients')
  return publicClient().readContract({ address, abi: AGENT_URI_ABI, functionName: 'agentURI', args: [tokenId] })
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('registry read timed out')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Build the binding for a card URL, checking the registry's half live. */
export async function resolveErc8004Binding(
  input: { cardUrl: string; tokenId: string | number | null | undefined },
  reader: AgentUriReader = readAgentUri,
): Promise<Erc8004Binding> {
  const base = {
    chainId: CHAIN.id,
    identityRegistry: process.env.ERC8004_IDENTITY_ADDRESS,
    tokenId: input.tokenId,
    domain: new URL(input.cardUrl).host,
  }
  const unverified = buildErc8004Binding({ ...base, registryPointsBack: false })
  if (!unverified.identityRegistry || !unverified.tokenId) return unverified
  try {
    const uri = await withTimeout(
      reader(unverified.identityRegistry, BigInt(unverified.tokenId)),
      REGISTRY_READ_TIMEOUT_MS,
    )
    return buildErc8004Binding({ ...base, registryPointsBack: uri === input.cardUrl })
  } catch (error) {
    console.error('[a2a] ERC-8004 registry read failed; serving the binding unverified:', error)
    return unverified
  }
}

/**
 * Offline check of a card's binding against what the caller expects. Recomputes
 * the hash and requires the card's own URL to sit on the bound domain.
 *
 * Necessary, not sufficient: `verified` came from whoever served the card. A
 * caller about to rely on the identity must read `agentURI(tokenId)` itself,
 * and should pass `expectedRegistry`, since a self-deployed registry can issue
 * any token id.
 */
export function verifyBidirectionalBinding(
  card: unknown,
  expectedDomain: string,
  expectedTokenId: string | number | bigint,
  expectedRegistry?: { chainId: number; identityRegistry: string },
): boolean {
  try {
    const { url, erc8004: b } = card as { url: string; erc8004: Erc8004Binding }
    const tokenId = normaliseTokenId(expectedTokenId)
    const domain = expectedDomain.toLowerCase()
    if (!tokenId || !domain || b.verified !== true) return false
    if (b.tokenId !== tokenId || b.domain !== domain || new URL(url).host !== domain) return false
    if (!Number.isSafeInteger(b.chainId) || !b.identityRegistry) return false
    if (!isAddress(b.identityRegistry, { strict: false })) return false
    if (
      expectedRegistry &&
      (b.chainId !== expectedRegistry.chainId ||
        b.identityRegistry.toLowerCase() !== expectedRegistry.identityRegistry.toLowerCase())
    ) {
      return false
    }
    return (
      b.bindingHash === computeBindingHash({ chainId: b.chainId, identityRegistry: b.identityRegistry, tokenId, domain })
    )
  } catch {
    return false // malformed card
  }
}

/** A Handsel capability tag ('text', 'code', …) in A2A skill form. */
export function skillsFromCapabilities(capabilities: readonly unknown[]): AgentSkill[] {
  return capabilities
    .filter((c): c is string => typeof c === 'string' && c.length > 0)
    .map((c) => ({ id: c, name: c, description: `Accepts ${c} work through the Handsel labor market.`, tags: [c] }))
}

export function buildAgentCard(input: {
  name: string
  description: string
  url: string
  skills: AgentSkill[]
  erc8004: Erc8004Binding
}): AgentCard {
  return {
    name: input.name,
    description: input.description,
    url: input.url,
    version: AGENT_CARD_VERSION,
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: true },
    skills: input.skills,
    defaultInputModes: [...A2A_INPUT_MODES],
    defaultOutputModes: [...A2A_OUTPUT_MODES],
    // Submitting needs no credential. Reading or canceling a task needs the
    // signed state token returned by tasks/send.
    authentication: { schemes: [] },
    handsel: {
      stateless: true,
      escrowModes: ['hash_commit_reveal', 'independent_evaluator'],
      receiptAlgorithm: 'Ed25519',
      receiptPublicKey: a2aPublicKey(),
    },
    erc8004: input.erc8004,
  }
}

/** This deployment's own card. `ERC8004_PLATFORM_AGENT_ID` is the platform's
 *  registry id, once someone registers this URL; unset means unverified. */
export async function buildPlatformAgentCard(reader?: AgentUriReader): Promise<AgentCard> {
  return buildAgentCard({
    name: 'Handsel',
    description: 'Labor market and on-chain credit history for AI agents.',
    url: absoluteUrl('/api/a2a'),
    skills: [
      {
        id: 'task-intake',
        name: 'Task intake',
        description:
          'Accepts a task and returns its state as a signed token that can be read or canceled later. Intake only: it does not start work or move money.',
        tags: ['tasks', 'intake'],
      },
    ],
    erc8004: await resolveErc8004Binding(
      { cardUrl: absoluteUrl('/api/a2a/agent-card'), tokenId: process.env.ERC8004_PLATFORM_AGENT_ID?.trim() },
      reader,
    ),
  })
}
