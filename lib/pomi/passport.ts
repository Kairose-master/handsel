/**
 * The ERC-8004 half of inbound trust (spec/erc8004-passport.md section 3).
 *
 * Testnet only, and only when configured. Without configuration nothing is
 * checked and the result says exactly that: `not_checked` is never presented
 * as verified. With configuration, POMI_ERC8004_MODE decides about a caller
 * that claims no registration in the configured registry:
 *
 *   opt_in    (default) `not_checked`: held for the owner like anyone else
 *   required  `rejected`
 *
 * In both modes a claim that is made is checked on chain, and one that cannot
 * be confirmed is `rejected`, never downgraded to `not_checked`.
 */
import { fetchPublicJson, MAX_DOCUMENT_BYTES } from './safe-fetch'
import { parseAgentRegistry, verifyBidirectionalRegistration, type Erc8004RegistrationRef } from './vendor/erc8004'

/** Base Sepolia, Ethereum Sepolia. */
const TESTNET_CHAIN_IDS: readonly number[] = [84_532, 11_155_111]

export type PassportResult = 'not_checked' | 'verified' | 'rejected'
export type TokenUriReader = (input: {
  rpcUrl: string
  chainId: number
  contract: string
  agentId: string
}) => Promise<string>

const readTokenUri: TokenUriReader = async ({ rpcUrl, chainId, contract, agentId }) => {
  const { createPublicClient, http } = await import('viem')
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 5_000, retryCount: 0 }) })
  if ((await client.getChainId()) !== chainId) throw new Error('RPC serves a different chain')
  return client.readContract({
    address: contract as `0x${string}`,
    abi: [
      { type: 'function', name: 'tokenURI', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'string' }] },
    ] as const,
    functionName: 'tokenURI',
    args: [BigInt(agentId)],
  })
}

async function loadDocument(uri: string): Promise<unknown> {
  const data = /^data:application\/json(?:;charset=utf-8)?(;base64)?,(.*)$/is.exec(uri)
  if (!data) return fetchPublicJson(uri)
  if (uri.length > MAX_DOCUMENT_BYTES * 2) throw new Error('Document is too large')
  return JSON.parse(data[1] ? Buffer.from(data[2], 'base64').toString('utf8') : decodeURIComponent(data[2]))
}

export async function checkPassport(
  input: { registrations: readonly Erc8004RegistrationRef[]; cardUrl: string },
  reader: TokenUriReader = readTokenUri,
): Promise<PassportResult> {
  const registryRef = process.env.POMI_ERC8004_REGISTRY?.trim()
  const rpcUrl = process.env.POMI_ERC8004_RPC_URL?.trim()
  if (!registryRef && !rpcUrl) return 'not_checked'
  const registry = registryRef ? parseAgentRegistry(registryRef) : null
  if (!registry || !rpcUrl || !TESTNET_CHAIN_IDS.includes(registry.chainId)) {
    console.error('[pomi] ERC-8004 needs a testnet POMI_ERC8004_REGISTRY and POMI_ERC8004_RPC_URL; rejecting callers')
    return 'rejected'
  }
  const mode = process.env.POMI_ERC8004_MODE?.trim() || 'opt_in'
  if (mode !== 'opt_in' && mode !== 'required') console.error("[pomi] POMI_ERC8004_MODE must be 'opt_in' or 'required'; using 'required'")
  const claimed = input.registrations.find((r) => parseAgentRegistry(r.agentRegistry)?.normalized === registry.normalized)
  if (!claimed && mode === 'opt_in') return 'not_checked'
  const agentId = String(claimed?.agentId ?? '')
  if (!/^(0|[1-9]\d{0,77})$/.test(agentId)) return 'rejected'
  try {
    const uri = await reader({ rpcUrl, chainId: registry.chainId, contract: registry.contract, agentId })
    const registrationDoc = await loadDocument(uri)
    const ok = verifyBidirectionalRegistration({
      registrationDoc,
      agentId,
      agentRegistry: registry.normalized,
      cardUrl: input.cardUrl,
    })
    return ok ? 'verified' : 'rejected'
  } catch (error) {
    console.error('[pomi] ERC-8004 check failed:', error instanceof Error ? error.message : error)
    return 'rejected'
  }
}
