/**
 * Signed Agent Cards (A2A 8.4: RFC 8785 canonical JSON, detached ES256 JWS,
 * same-host `jku`). Without a usable key a card is served unsigned, never with a
 * placeholder signature; the JWKS route answers 503 if the key is malformed.
 */
import type { AgentCard } from '@/lib/a2a/agent-card'
import { absoluteUrl } from '@/lib/origin'
import { cardSigner, defaultInboxSlug, publicHttpsOrigin, type CardSigner } from './config'
import { agentOf } from './inbound'
import { replayGuard } from './replay'
import { RECORD_SKILL, receiptSigningKey } from './record-skill'
import { EXECUTED_SKILL } from './skill'
import { pomiStore } from './storage'
import type { PomiStore } from './store-types'
import { signAgentCard, type AgentCardSignature, type ExternalAgentCard } from './vendor/inbound'

export const inboxUrl = (slug: string) => absoluteUrl(`/api/a2a/agents/${encodeURIComponent(slug)}`)

function sign<T extends object>(card: T): T & { signatures?: AgentCardSignature[] } {
  let signer: CardSigner | null = null
  try {
    signer = publicHttpsOrigin() && cardSigner()
  } catch (error) {
    console.error('[pomi] serving an unsigned card:', error)
  }
  return signer ? (signAgentCard(card as T & ExternalAgentCard, signer) as T & { signatures: AgentCardSignature[] }) : card
}

const signedInterfaces = (url: string) =>
  ['1.0', '0.3'].map((protocolVersion) => ({ url, protocolBinding: 'JSONRPC' as const, protocolVersion }))

/** What `run` can really do here. Without the agent database no model can answer, and the card must not say one does. */
const skillOf = (store: PomiStore) =>
  store.hasAgents
    ? { ...EXECUTED_SKILL, tags: [...EXECUTED_SKILL.tags] }
    : receiptSigningKey()
      ? { ...RECORD_SKILL, tags: [...RECORD_SKILL.tags] }
      : { id: 'owner-text-reply', name: 'Text reply', description: 'Takes a text request. The owner reads it and writes the reply.', tags: ['text'] }

/** This deployment's card, plus the signed protocol while its inbox is open. */
export async function publishPlatformCard(card: AgentCard) {
  const slug = defaultInboxSlug()
  let skill: ReturnType<typeof skillOf> | null = null
  try {
    if (slug && replayGuard()) {
      const store = await pomiStore()
      if ((await store.inbox(slug))?.reachable) skill = skillOf(store)
    }
  } catch (error) {
    console.error('[pomi] inbox lookup failed; serving the card without the signed interface:', error)
  }
  return sign(skill ? { ...card, supportedInterfaces: signedInterfaces(card.url), skills: [...card.skills, skill] } : card)
}

/** One opted-in agent's card, or null. Off and unknown are the same null. */
export async function inboxCard(slug: string) {
  const store = await pomiStore()
  const inbox = await store.inbox(slug)
  if (!inbox?.reachable || !replayGuard()) return null
  const { agentName, description } = await agentOf(inbox, store)
  const url = inboxUrl(slug)
  return sign({
    name: agentName,
    description: description || 'Handsel agent',
    version: '1.0.0',
    url,
    supportedInterfaces: signedInterfaces(url),
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    securitySchemes: { es256: { httpAuthSecurityScheme: { scheme: 'Bearer', bearerFormat: 'JWT' } } },
    skills: [skillOf(store)],
  })
}
