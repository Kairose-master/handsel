/** POMI_ERC8004_MODE: who is held as `not_checked`, who is verified, and who is turned away. No network. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkPassport } from '@/lib/pomi/passport'
import { buildRegistrationDocument } from '@/lib/pomi/vendor/erc8004'

const ADDRESS = '0x8004A818BFB912233c491871b3d84c89A494BD9e'
const REGISTRY = `eip155:84532:${ADDRESS}`
const CARD_URL = 'https://caller.example/card.json'
const claim = (agentId: number | string = 42, agentRegistry = REGISTRY.toLowerCase()) => [{ agentId, agentRegistry }]
const documentUri = (over: { cardUrl?: string; agentId?: number } = {}) =>
  `data:application/json,${encodeURIComponent(
    JSON.stringify(buildRegistrationDocument({ name: 'C', description: 'C', cardUrl: CARD_URL, agentId: 42, agentRegistry: REGISTRY, ...over })),
  )}`
const reader = vi.fn()
const check = (registrations: { agentId: number | string; agentRegistry: string }[]) => checkPassport({ registrations, cardUrl: CARD_URL }, reader)

beforeEach(() => {
  reader.mockReset().mockResolvedValue(documentUri())
  vi.stubEnv('POMI_ERC8004_REGISTRY', REGISTRY)
  vi.stubEnv('POMI_ERC8004_RPC_URL', 'https://rpc.example')
  vi.stubEnv('POMI_ERC8004_MODE', '')
  vi.stubGlobal('fetch', () => { throw new Error('Network was used') })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe.each(['', 'opt_in'])('mode %j', (mode) => {
  beforeEach(() => vi.stubEnv('POMI_ERC8004_MODE', mode))

  it('lets a caller without a claim through as not_checked, without asking the chain', async () => {
    expect(await check([])).toBe('not_checked')
    expect(await check(claim(42, `eip155:8453:${ADDRESS.toLowerCase()}`))).toBe('not_checked') // some other registry
    expect(reader).not.toHaveBeenCalled()
  })

  it('verifies a claim on chain', async () => {
    expect(await check(claim())).toBe('verified')
    expect(reader).toHaveBeenCalledWith({ rpcUrl: 'https://rpc.example', chainId: 84_532, contract: ADDRESS.toLowerCase(), agentId: '42' })
  })

  it('rejects a claim that is forged, malformed or cannot be confirmed', async () => {
    reader.mockResolvedValue(documentUri({ cardUrl: 'https://victim.example/card.json' }))
    expect(await check(claim())).toBe('rejected')
    reader.mockResolvedValue(documentUri({ agentId: 7 }))
    expect(await check(claim())).toBe('rejected')
    reader.mockResolvedValue('data:application/json,nonsense')
    expect(await check(claim())).toBe('rejected')
    reader.mockRejectedValue(new Error('no such token, or RPC down'))
    expect(await check(claim())).toBe('rejected')
    reader.mockClear()
    expect(await check(claim('not-a-number'))).toBe('rejected')
    expect(reader).not.toHaveBeenCalled()
  })
})

describe('strictness', () => {
  it.each(['required', 'optin'])('mode %j rejects a caller without a claim', async (mode) => {
    vi.stubEnv('POMI_ERC8004_MODE', mode)
    expect(await check([])).toBe('rejected')
    expect(await check(claim())).toBe('verified')
  })

  it('accepts Ethereum Sepolia and refuses mainnets and half a configuration', async () => {
    const sepolia = `eip155:11155111:${ADDRESS}`
    vi.stubEnv('POMI_ERC8004_REGISTRY', sepolia)
    expect(await check([])).toBe('not_checked')
    for (const bad of [`eip155:8453:${ADDRESS}`, `eip155:1:${ADDRESS}`, 'nonsense', '']) {
      vi.stubEnv('POMI_ERC8004_REGISTRY', bad)
      expect(await check([]), bad).toBe('rejected')
      expect(await check(claim(42, bad.toLowerCase())), bad).toBe('rejected')
    }
    vi.stubEnv('POMI_ERC8004_REGISTRY', sepolia)
    vi.stubEnv('POMI_ERC8004_RPC_URL', '')
    expect(await check([])).toBe('rejected')
    expect(reader).not.toHaveBeenCalled()
  })

  it('checks nothing when nothing is configured', async () => {
    vi.stubEnv('POMI_ERC8004_REGISTRY', '')
    vi.stubEnv('POMI_ERC8004_RPC_URL', '')
    vi.stubEnv('POMI_ERC8004_MODE', 'required')
    expect(await check(claim())).toBe('not_checked')
  })
})
