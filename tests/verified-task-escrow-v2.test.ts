import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Common, Hardfork } from '@ethereumjs/common'
import { Address as EjsAddress, bytesToHex, hexToBytes } from '@ethereumjs/util'
import { VM } from '@ethereumjs/vm'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  decodeErrorResult,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  encodePacked,
  keccak256,
  parseSignature,
  toFunctionSelector,
  toHex,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  TASK_STATUS,
  VERIFIED_ESCROW_V2_ABI,
  encodeClaimTask,
  encodeEvaluatorTimeout,
  encodeFinalizeTask,
  encodePostEvaluatedTask,
  encodeRaiseDispute,
  encodeSubmitVerdict,
  encodeSubmitWork,
  escrowV2DomainSeparator,
  verdictDigest,
  verdictTypedData,
  verifyVerdictSignature,
  type Verdict,
} from '@/lib/onchain/verified-task-v2'

/**
 * VerifiedTaskEscrowV2 compiled from source here and executed on a real EVM.
 * No fixture, so the test cannot pass against a stale build; no RPC, so
 * nothing here says how Circle's USDC behaves.
 */

const CHAIN_ID = 84532
const HOUR = 3600
const DAY = 24 * HOUR
const WINDOW = 2 * HOUR
const BOUNTY = 5_000_000n
const FUNDS = 100_000_000n

const h = (label: string): Hex => keccak256(toHex(label))
const SPEC = h('spec')
const WORK = h('work')
const WHY = h('rationale')
const EVIDENCE = h('evidence')

// Throwaway keys derived from labels; they have never held anything.
const evaluatorKey = privateKeyToAccount(h('test evaluator'))
const forgerKey = privateKeyToAccount(h('test forger'))

const requester: Address = '0x1111111111111111111111111111111111111111'
const solver: Address = '0x2222222222222222222222222222222222222222'
const arbiter: Address = '0x4444444444444444444444444444444444444444'
const stranger: Address = '0x6666666666666666666666666666666666666666'
const evaluator = evaluatorKey.address

// ------------------------------------------------------------------- compile

type Artifact = { abi: Abi; bytecode: Hex }
type SolcOutput = {
  errors?: { severity: string; formattedMessage: string }[]
  contracts: Record<string, Record<string, { abi: Abi; evm: { bytecode: { object: string }; deployedBytecode: { object: string } } }>>
}

/** A smart-account evaluator: approves exactly what its owner key signed. */
const WALLET_SOURCE = `
pragma solidity ^0.8.24;
contract TestWallet {
    address immutable owner;
    constructor(address o) { owner = o; }
    function isValidSignature(bytes32 d, bytes calldata s) external view returns (bytes4) {
        address a = ecrecover(d, uint8(s[64]), bytes32(s[0:32]), bytes32(s[32:64]));
        return a == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}`

const V2 = 'contracts/src/VerifiedTaskEscrowV2.sol'
const DOUBLES = 'contracts/test/TestDoubles.sol'
const artifacts: Record<string, Artifact> = {}
let runtimeBytes = 0

function compile() {
  const solc = createRequire(import.meta.url)('solc') as { compile(input: string): string }
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: 'Solidity',
        sources: {
          [V2]: { content: readFileSync(V2, 'utf8') },
          [DOUBLES]: { content: readFileSync(DOUBLES, 'utf8') },
          'TestWallet.sol': { content: WALLET_SOURCE },
        },
        // Same settings as contracts/foundry.toml, which has no via_ir.
        settings: {
          optimizer: { enabled: true, runs: 200 },
          outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
        },
      }),
    ),
  ) as SolcOutput
  const errors = (output.errors ?? []).filter((e) => e.severity === 'error')
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'))
  for (const file of Object.values(output.contracts)) {
    for (const [name, c] of Object.entries(file)) {
      artifacts[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` }
    }
  }
  runtimeBytes = output.contracts[V2].VerifiedTaskEscrowV2.evm.deployedBytecode.object.length / 2
}

// ------------------------------------------------------------------- harness

let vm: VM
let now: number
let escrow: Address
let usdc: Address
let registry: Address

async function run(from: Address, to: Address | undefined, data: Hex) {
  const result = await vm.evm.runCall({
    caller: new EjsAddress(hexToBytes(from)),
    to: to && new EjsAddress(hexToBytes(to)),
    data: hexToBytes(data),
    gasLimit: 30_000_000n,
    block: { header: { timestamp: BigInt(now), number: 1n } } as never,
  })
  const returned = bytesToHex(result.execResult.returnValue) as Hex
  if (result.execResult.exceptionError) {
    let reason: string = result.execResult.exceptionError.error
    if (returned !== '0x') {
      const decoded = decodeErrorResult({ abi: VERIFIED_ESCROW_V2_ABI as Abi, data: returned })
      reason = decoded.errorName === 'Error' ? String(decoded.args?.[0]) : decoded.errorName
    }
    throw new Error(reason)
  }
  return { returned, created: result.createdAddress }
}

async function deploy(name: string, args: readonly unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifacts[name]
  const { created } = await run(requester, undefined, encodeDeployData({ abi, bytecode, args: args as never }))
  return bytesToHex(created!.bytes) as Address
}

async function call<T = unknown>(from: Address, to: Address, name: string, fn: string, args: readonly unknown[] = []) {
  const { abi } = artifacts[name]
  const { returned } = await run(from, to, encodeFunctionData({ abi, functionName: fn, args }))
  return decodeFunctionResult({ abi, functionName: fn, data: returned }) as T
}

const onEscrow = <T = unknown>(from: Address, fn: string, args: readonly unknown[] = []) =>
  call<T>(from, escrow, 'VerifiedTaskEscrowV2', fn, args)
/** Calldata built by the library encoders, so they are what is under test. */
const send = (from: Address, data: Hex) => run(from, escrow, data)
const balance = (who: Address) => call<bigint>(stranger, usdc, 'TestUSDC', 'balanceOf', [who])

type TaskView = { status: number; solver: Address; deadline: bigint; submissionHash: Hex; passed: boolean }
const getTask = (id: bigint) => onEscrow<TaskView>(stranger, 'getTask', [id])

/** Asserts who holds the money, and that none is created or lost. */
async function expectBalances(expected: { requester: bigint; solver: bigint; escrow: bigint }) {
  expect({
    requester: await balance(requester),
    solver: await balance(solver),
    escrow: await balance(escrow),
  }).toEqual(expected)
  expect(expected.requester + expected.solver + expected.escrow).toBe(FUNDS)
}
const ESCROWED = { requester: FUNDS - BOUNTY, solver: 0n, escrow: BOUNTY }
const REFUNDED = { requester: FUNDS, solver: 0n, escrow: 0n }
const PAID = { requester: FUNDS - BOUNTY, solver: BOUNTY, escrow: 0n }

const post = async (overrides: Partial<Parameters<typeof encodePostEvaluatedTask>[0]> = {}, from = requester) => {
  await send(
    from,
    encodePostEvaluatedTask({
      bounty: BOUNTY,
      minScore: 50n,
      specHash: SPEC,
      evaluator,
      challengeWindow: BigInt(WINDOW),
      ...overrides,
    }),
  )
  return onEscrow<bigint>(stranger, 'taskCount')
}

async function submitted(overrides: Parameters<typeof post>[0] = {}) {
  const id = await post(overrides)
  await send(solver, encodeClaimTask(id))
  await send(solver, encodeSubmitWork(id, WORK))
  return id
}

async function verdictFor(id: bigint, passed: boolean): Promise<Verdict> {
  const task = await getTask(id)
  return {
    taskId: id,
    solver: task.solver,
    submissionHash: task.submissionHash,
    passed,
    rationaleHash: WHY,
    deadline: task.deadline,
  }
}

const ref = () => ({ chainId: CHAIN_ID, address: escrow })
const sign = (verdict: Verdict, key = evaluatorKey, at = ref()) => key.signTypedData(verdictTypedData(at, verdict))

async function judged(passed: boolean) {
  const id = await submitted()
  const verdict = await verdictFor(id, passed)
  await send(stranger, encodeSubmitVerdict(verdict, await sign(verdict)))
  return id
}

beforeAll(compile, 120_000)

beforeEach(async () => {
  now = 1_800_000_000
  vm = await VM.create({
    common: Common.custom({ chainId: CHAIN_ID }, { hardfork: Hardfork.Shanghai }),
  })
  usdc = await deploy('TestUSDC')
  registry = await deploy('TestRegistry')
  escrow = await deploy('VerifiedTaskEscrowV2', [usdc, registry, arbiter])
  await call(requester, usdc, 'TestUSDC', 'mint', [requester, FUNDS])
  await call(requester, usdc, 'TestUSDC', 'approve', [escrow, FUNDS])
  for (const who of [requester, solver, evaluator, arbiter, stranger]) {
    await call(requester, registry, 'TestRegistry', 'setScore', [who, 80n])
  }
})

// -------------------------------------------------------------------- tests

describe('the library matches the contract', () => {
  it('declares the same ABI the compiler emits, minus the arbiter ruling', () => {
    // Names and types only; `internalType` is compiler metadata.
    type Param = { name?: string; type: string; indexed?: boolean; components?: readonly Param[] }
    type Entry = { type: string; name?: string; stateMutability?: string; inputs?: readonly Param[]; outputs?: readonly Param[] }
    const params = (list: readonly Param[] = []): string =>
      list
        .map((p) => `${p.type}${p.components ? `(${params(p.components)})` : ''}${p.indexed ? ' indexed' : ''} ${p.name ?? ''}`)
        .join(',')
    const shape = (abi: unknown) =>
      (abi as Entry[])
        .map((e) => `${e.type} ${e.name ?? ''}(${params(e.inputs)}) ${e.stateMutability ?? ''} -> ${params(e.outputs)}`)
        .sort()
    const compiled = artifacts.VerifiedTaskEscrowV2.abi
    const exposed = compiled.filter((e) => !(e.type === 'function' && e.name === 'resolveDispute'))
    expect(exposed).toHaveLength(compiled.length - 1)
    expect(shape(VERIFIED_ESCROW_V2_ABI)).toEqual(shape(exposed))
  })

  it('computes the same domain separator and verdict digest', async () => {
    const id = await submitted()
    expect(await onEscrow(stranger, 'domainSeparator')).toBe(escrowV2DomainSeparator(ref()))
    for (const passed of [true, false]) {
      expect(await onEscrow(stranger, 'verdictDigest', [id, passed, WHY])).toBe(
        verdictDigest(ref(), await verdictFor(id, passed)),
      )
    }
  })

  it('fits the EIP-170 code size limit', () => {
    expect(runtimeBytes).toBeGreaterThan(0)
    expect(runtimeBytes).toBeLessThanOrEqual(24_576)
  })

  it('refuses mainnet and indeterminate verdicts', async () => {
    const verdict = await verdictFor(await submitted(), true)
    expect(() => verdictTypedData({ chainId: 8453, address: escrow }, verdict)).toThrow(/testnet-only/)
    const indeterminate = { ...verdict, passed: null as unknown as boolean }
    expect(() => verdictTypedData(ref(), indeterminate)).toThrow(/indeterminate/)
    expect(() => encodeSubmitVerdict(indeterminate, '0x')).toThrow(/indeterminate/)
  })
})

describe('(a) nobody judges their own work', () => {
  it('rejects evaluator == requester', async () => {
    await expect(post({ evaluator: requester })).rejects.toThrow('SelfEvaluation')
  })

  it('rejects evaluator == solver', async () => {
    const id = await post()
    await expect(send(evaluator, encodeClaimTask(id))).rejects.toThrow('SelfEvaluation')
  })

  it('rejects a zero evaluator and solver == requester', async () => {
    await expect(post({ evaluator: zeroAddress })).rejects.toThrow('ZeroAddress')
    const id = await post()
    await expect(send(requester, encodeClaimTask(id))).rejects.toThrow('SelfSolve')
  })

  it('keeps the arbiter out of every other role', async () => {
    await expect(post({ evaluator: arbiter })).rejects.toThrow('ArbiterConflict')
    await expect(post({}, arbiter)).rejects.toThrow('ArbiterConflict')
    const id = await post()
    await expect(send(arbiter, encodeClaimTask(id))).rejects.toThrow('ArbiterConflict')
  })

  it('enforces minScore at the boundary', async () => {
    const id = await post()
    await call(requester, registry, 'TestRegistry', 'setScore', [solver, 49n])
    await expect(send(solver, encodeClaimTask(id))).rejects.toThrow('ScoreTooLow')
    await call(requester, registry, 'TestRegistry', 'setScore', [solver, 50n])
    await send(solver, encodeClaimTask(id))
    expect((await getTask(id)).status).toBe(TASK_STATUS.Claimed)
  })
})

describe('(b) only the designated evaluator can produce a verdict', () => {
  /** The contract and the off-chain check must agree on every rejection. */
  async function expectRejected(verdict: Verdict, signature: Hex) {
    await expect(send(stranger, encodeSubmitVerdict(verdict, signature))).rejects.toThrow('BadSignature')
    expect(
      await verifyVerdictSignature({ escrow: ref(), verdict, evaluator, signature, nowSeconds: BigInt(now) }),
    ).toBe(false)
    expect((await getTask(verdict.taskId)).status).toBe(TASK_STATUS.Submitted)
  }

  it('rejects another key, and malformed bytes', async () => {
    const verdict = await verdictFor(await submitted(), true)
    await expectRejected(verdict, await sign(verdict, forgerKey))
    await expectRejected(verdict, '0x')
    await expectRejected(verdict, `0x${'00'.repeat(65)}`)
    await expectRejected(verdict, `0x${'00'.repeat(64)}1b`)
  })

  it('rejects a signature over any other field value', async () => {
    const verdict = await verdictFor(await submitted(), true)
    const altered: Partial<Verdict>[] = [
      { taskId: verdict.taskId + 1n },
      { solver: stranger },
      { submissionHash: h('other work') },
      { passed: false },
      { rationaleHash: h('other rationale') },
      { deadline: verdict.deadline + 1n },
    ]
    for (const change of altered) await expectRejected(verdict, await sign({ ...verdict, ...change }))
  })

  it('rejects a signature for another chain or another escrow', async () => {
    const verdict = await verdictFor(await submitted(), true)
    await expectRejected(verdict, await sign(verdict, evaluatorKey, { ...ref(), chainId: 31337 }))
    await expectRejected(verdict, await sign(verdict, evaluatorKey, { ...ref(), address: stranger }))
  })

  it('rejects the malleable twin of a valid signature', async () => {
    const verdict = await verdictFor(await submitted(), true)
    const { r, s, yParity } = parseSignature(await sign(verdict))
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
    const flipped = toHex(n - BigInt(s), { size: 32 })
    await expectRejected(verdict, `${r}${flipped.slice(2)}${yParity === 0 ? '1c' : '1b'}` as Hex)
  })

  it('accepts a verdict once, and never after its deadline', async () => {
    const id = await submitted()
    const verdict = await verdictFor(id, true)
    const signature = await sign(verdict)
    const check = () =>
      verifyVerdictSignature({ escrow: ref(), verdict, evaluator, signature, nowSeconds: BigInt(now) })

    now = Number(verdict.deadline) + 1
    expect(await check()).toBe(false)
    await expect(send(stranger, encodeSubmitVerdict(verdict, signature))).rejects.toThrow('DeadlinePassed')

    now = Number(verdict.deadline)
    expect(await check()).toBe(true)
    await send(stranger, encodeSubmitVerdict(verdict, signature))
    await expect(send(stranger, encodeSubmitVerdict(verdict, signature))).rejects.toThrow('WrongStatus')
  })

  it('accepts a smart-account evaluator through ERC-1271, and only its owner', async () => {
    const wallet = await deploy('TestWallet', [evaluator])
    const id = await submitted({ evaluator: wallet })
    const verdict = await verdictFor(id, true)
    await expect(
      send(stranger, encodeSubmitVerdict(verdict, await sign(verdict, forgerKey))),
    ).rejects.toThrow('BadSignature')
    await send(stranger, encodeSubmitVerdict(verdict, await sign(verdict)))
    expect((await getTask(id)).status).toBe(TASK_STATUS.Judged)
  })
})

describe('(c) a failing verdict never pays the worker', () => {
  it('refunds the requester on finalize', async () => {
    const id = await judged(false)
    await expectBalances(ESCROWED)
    now += WINDOW + 1
    await send(stranger, encodeFinalizeTask(id))
    await expectBalances(REFUNDED)
    expect((await getTask(id)).status).toBe(TASK_STATUS.Refunded)
  })
})

describe('(d) a dispute pauses finalization', () => {
  it.each([
    ['requester', requester],
    ['solver', solver],
  ])('when raised by the %s', async (_name, party) => {
    const id = await judged(true)
    await send(party, encodeRaiseDispute(id, EVIDENCE))
    now += WINDOW + 1
    await expect(send(stranger, encodeFinalizeTask(id))).rejects.toThrow('DisputeActive')
    await expectBalances(ESCROWED)
  })

  it('only by a party, and only inside the window', async () => {
    const id = await judged(true)
    await expect(send(stranger, encodeRaiseDispute(id, EVIDENCE))).rejects.toThrow('NotParty')
    await expect(send(evaluator, encodeRaiseDispute(id, EVIDENCE))).rejects.toThrow('NotParty')
    now += WINDOW + 1
    await expect(send(requester, encodeRaiseDispute(id, EVIDENCE))).rejects.toThrow('DeadlinePassed')
  })

  it.each([
    [true, false, REFUNDED],
    [false, true, PAID],
  ])('verdict %s overturned to %s by the arbiter', async (verdict, ruling, outcome) => {
    const id = await judged(verdict)
    await send(requester, encodeRaiseDispute(id, EVIDENCE))
    await expect(onEscrow(requester, 'resolveDispute', [id, ruling, WHY])).rejects.toThrow('NotArbiter')
    await onEscrow(arbiter, 'resolveDispute', [id, ruling, WHY])
    await expectBalances(outcome)
  })

  it.each([
    [true, PAID],
    [false, REFUNDED],
  ])('an absent arbiter leaves verdict %s standing', async (verdict, outcome) => {
    const id = await judged(verdict)
    await send(solver, encodeRaiseDispute(id, EVIDENCE))
    now += 14 * DAY
    await expect(onEscrow(stranger, 'expireDispute', [id])).rejects.toThrow('NotExpired')
    now += 1
    await expect(onEscrow(arbiter, 'resolveDispute', [id, !verdict, WHY])).rejects.toThrow('DeadlinePassed')
    await onEscrow(stranger, 'expireDispute', [id])
    await expectBalances(outcome)
  })
})

describe('(e) a stalled participant cannot freeze the bounty', () => {
  it('refunds on evaluator timeout without marking the solver as failed', async () => {
    const id = await submitted()
    now += 3 * DAY
    await expect(send(requester, encodeEvaluatorTimeout(id))).rejects.toThrow('NotExpired')
    now += 1
    await send(stranger, encodeEvaluatorTimeout(id))
    await expectBalances(REFUNDED)
    expect((await getTask(id)).status).toBe(TASK_STATUS.Expired)
  })

  it('cannot be used to escape a verdict that did arrive', async () => {
    const id = await judged(true)
    now += 30 * DAY
    await expect(send(requester, encodeEvaluatorTimeout(id))).rejects.toThrow('WrongStatus')
  })

  it('refunds when the solver claims and never submits', async () => {
    const id = await post()
    await send(solver, encodeClaimTask(id))
    await expect(onEscrow(requester, 'cancelTask', [id])).rejects.toThrow('WrongStatus')
    now += 7 * DAY
    await expect(onEscrow(stranger, 'reclaimExpired', [id])).rejects.toThrow('NotExpired')
    now += 1
    await expect(send(solver, encodeSubmitWork(id, WORK))).rejects.toThrow('DeadlinePassed')
    await onEscrow(stranger, 'reclaimExpired', [id])
    await expectBalances(REFUNDED)
  })
})

describe('(f) the happy path', () => {
  it('pays the solver once, after the challenge window', async () => {
    const id = await judged(true)
    now += WINDOW
    await expect(send(solver, encodeFinalizeTask(id))).rejects.toThrow('NotExpired')
    await expectBalances(ESCROWED)

    now += 1
    await send(stranger, encodeFinalizeTask(id))
    await expectBalances(PAID)
    expect((await getTask(id)).status).toBe(TASK_STATUS.Completed)
    await expect(send(solver, encodeFinalizeTask(id))).rejects.toThrow('WrongStatus')
  })

  it("settles one task without touching another's escrow", async () => {
    const first = await judged(true)
    await post()
    now += WINDOW + 1
    await send(stranger, encodeFinalizeTask(first))
    await expectBalances({ requester: FUNDS - 2n * BOUNTY, solver: BOUNTY, escrow: BOUNTY })
  })
})

describe('input guards', () => {
  it('rejects unbounded or zero windows, zero bounties and empty submissions', async () => {
    await expect(post({ challengeWindow: 0n })).rejects.toThrow('BadChallengeWindow')
    await expect(post({ challengeWindow: BigInt(30 * DAY + 1) })).rejects.toThrow('BadChallengeWindow')
    await expect(post({ bounty: 0n })).rejects.toThrow('ZeroBounty')
    const id = await post()
    await send(solver, encodeClaimTask(id))
    await expect(send(solver, encodeSubmitWork(id, zeroHash))).rejects.toThrow('EmptySubmission')
    await expect(send(stranger, encodeSubmitWork(id, WORK))).rejects.toThrow('NotSolver')
    await expect(send(solver, encodeClaimTask(99n))).rejects.toThrow('NoSuchTask')
  })
})

describe('HashCommitReveal keeps V1 behaviour', () => {
  const ANSWER = '42'
  const SALT = h('salt')
  const commitment = (id: bigint, answer: string) =>
    keccak256(encodePacked(['uint256', 'address', 'bytes32', 'bytes'], [id, solver, SALT, toHex(answer)]))

  async function committed(answer: string) {
    await onEscrow(requester, 'postTask', [BOUNTY, 50n, SPEC, keccak256(toHex(ANSWER))])
    const id = await onEscrow<bigint>(stranger, 'taskCount')
    await onEscrow(solver, 'commitAnswer', [id, commitment(id, answer)])
    return id
  }

  it('keeps the V1 function selectors', () => {
    const selectors = (VERIFIED_ESCROW_V2_ABI as Abi).flatMap((e) =>
      e.type === 'function' ? [toFunctionSelector(e)] : [],
    )
    for (const sig of [
      'postTask(uint256,uint256,bytes32,bytes32)',
      'commitAnswer(uint256,bytes32)',
      'revealAnswer(uint256,string,bytes32)',
      'reclaimExpired(uint256)',
      'cancelTask(uint256)',
    ]) {
      expect(selectors, sig).toContain(toFunctionSelector(sig))
    }
  })

  it('pays a correct reveal instantly', async () => {
    const id = await committed(ANSWER)
    await expect(onEscrow(solver, 'revealAnswer', [id, 'other', SALT])).rejects.toThrow('BadCommitment')
    await onEscrow(solver, 'revealAnswer', [id, ANSWER, SALT])
    await expectBalances(PAID)
  })

  it('reopens on a wrong answer, and the requester can then cancel', async () => {
    const id = await committed('41')
    await onEscrow(solver, 'revealAnswer', [id, '41', SALT])
    expect((await getTask(id)).status).toBe(TASK_STATUS.Open)
    await expectBalances(ESCROWED)
    await expect(onEscrow(stranger, 'cancelTask', [id])).rejects.toThrow('NotRequester')
    await onEscrow(requester, 'cancelTask', [id])
    await expectBalances(REFUNDED)
  })

  it('reopens an unrevealed commit after the window', async () => {
    const id = await committed(ANSWER)
    now += HOUR
    await expect(onEscrow(stranger, 'reclaimExpired', [id])).rejects.toThrow('NotExpired')
    now += 1
    await onEscrow(stranger, 'reclaimExpired', [id])
    expect((await getTask(id)).status).toBe(TASK_STATUS.Open)
  })

  it('does not let either mode use the other one’s functions', async () => {
    await onEscrow(requester, 'postTask', [BOUNTY, 50n, SPEC, keccak256(toHex(ANSWER))])
    const hashTask = await onEscrow<bigint>(stranger, 'taskCount')
    await expect(send(solver, encodeClaimTask(hashTask))).rejects.toThrow('WrongMode')
    const evaluated = await post()
    await expect(onEscrow(solver, 'commitAnswer', [evaluated, SALT])).rejects.toThrow('WrongMode')
  })
})
