/**
 * VerifiedTaskEscrowV2 — ABI, calldata encoders, and the EIP-712 verdict.
 *
 * Pure and stateless: no env, no RPC client, no cache. Everything needed to
 * check a verdict travels with it, so any server can verify one it has never
 * seen before. That is also why this does not import `./config`, which reads
 * the environment at module load.
 *
 * Testnet only: the chain table holds Base Sepolia and local anvil, and any
 * other chain id throws instead of producing a signable payload.
 */
import {
  domainSeparator,
  encodeFunctionData,
  hashTypedData,
  isAddressEqual,
  parseAbi,
  parseSignature,
  recoverTypedDataAddress,
  size,
  type Address,
  type Chain,
  type Hex,
} from 'viem'
import { baseSepolia, foundry } from 'viem/chains'

export const ESCROW_V2_CHAINS: Readonly<Record<number, Chain>> = {
  [baseSepolia.id]: baseSepolia,
  [foundry.id]: foundry,
}

export function escrowV2Chain(chainId: number): Chain {
  const chain = ESCROW_V2_CHAINS[chainId]
  if (!chain) {
    throw new Error(
      `VerifiedTaskEscrowV2 is testnet-only: chain ${chainId} is not one of ${Object.keys(ESCROW_V2_CHAINS).join(', ')}`,
    )
  }
  return chain
}

/** Mirrors `enum Mode`. */
export const TASK_MODE = { HashCommitReveal: 0, IndependentEvaluator: 1 } as const

/** Mirrors `enum Status`. NOT the same numbering as V1. */
export const TASK_STATUS = {
  None: 0,
  Open: 1,
  Committed: 2,
  Claimed: 3,
  Submitted: 4,
  Judged: 5,
  Disputed: 6,
  Completed: 7,
  Refunded: 8,
  Expired: 9,
  Cancelled: 10,
} as const

/**
 * Pinned against the compiled contract by tests/verified-task-escrow-v2.test.ts.
 *
 * One function is left out on purpose: `resolveDispute`, the arbiter's ruling.
 * Off-chain code here may not settle a V2 dispute outside lib/dispute-gate.ts
 * (tests/dispute-policy.test.ts), so this module offers no way to encode one.
 */
export const VERIFIED_ESCROW_V2_ABI = parseAbi([
  'struct Task { address requester; uint8 mode; uint8 status; bool passed; address solver; uint64 deadline; address evaluator; uint64 challengeWindow; uint256 bounty; uint256 minScore; bytes32 specHash; bytes32 answerHash; bytes32 commitment; bytes32 submissionHash; bytes32 rationaleHash; bytes32 evidenceHash; }',
  'constructor(address _usdc, address _registry, address _arbiter)',

  'function REVEAL_WINDOW() view returns (uint64)',
  'function SUBMISSION_WINDOW() view returns (uint64)',
  'function EVALUATION_WINDOW() view returns (uint64)',
  'function DISPUTE_WINDOW() view returns (uint64)',
  'function MIN_CHALLENGE_WINDOW() view returns (uint64)',
  'function MAX_CHALLENGE_WINDOW() view returns (uint64)',
  'function VERDICT_TYPEHASH() view returns (bytes32)',
  'function usdc() view returns (address)',
  'function registry() view returns (address)',
  'function arbiter() view returns (address)',
  'function taskCount() view returns (uint256)',
  'function getTask(uint256 taskId) view returns (Task)',
  'function domainSeparator() view returns (bytes32)',
  'function verdictDigest(uint256 taskId, bool passed, bytes32 rationaleHash) view returns (bytes32)',

  'function postTask(uint256 bounty, uint256 minScore, bytes32 specHash, bytes32 answerHash) returns (uint256 taskId)',
  'function commitAnswer(uint256 taskId, bytes32 commitment)',
  'function revealAnswer(uint256 taskId, string answer, bytes32 salt)',

  'function postEvaluatedTask(uint256 bounty, uint256 minScore, bytes32 specHash, address evaluator, uint64 challengeWindow) returns (uint256 taskId)',
  'function claimTask(uint256 taskId)',
  'function submitWork(uint256 taskId, bytes32 submissionHash)',
  'function submitVerdict(uint256 taskId, bool passed, bytes32 rationaleHash, bytes evaluatorSig)',
  'function raiseDispute(uint256 taskId, bytes32 evidenceHash)',
  'function expireDispute(uint256 taskId)',
  'function finalizeTask(uint256 taskId)',
  'function evaluatorTimeout(uint256 taskId)',
  'function reclaimExpired(uint256 taskId)',
  'function cancelTask(uint256 taskId)',

  'event TaskPosted(uint256 indexed taskId, address indexed requester, uint256 bounty, uint256 minScore, bytes32 specHash)',
  'event EvaluatorAssigned(uint256 indexed taskId, address indexed evaluator, uint64 challengeWindow)',
  'event AnswerCommitted(uint256 indexed taskId, address indexed solver, uint256 revealDeadline)',
  'event RevealFailed(uint256 indexed taskId, address indexed solver)',
  'event CommitExpired(uint256 indexed taskId, address indexed solver)',
  'event TaskClaimed(uint256 indexed taskId, address indexed solver, uint64 submissionDeadline)',
  'event ClaimExpired(uint256 indexed taskId, address indexed solver)',
  'event WorkSubmitted(uint256 indexed taskId, address indexed solver, bytes32 submissionHash, uint64 verdictDeadline)',
  'event VerdictSubmitted(uint256 indexed taskId, address indexed evaluator, bool passed, bytes32 rationaleHash, uint64 challengeDeadline)',
  'event EvaluatorTimedOut(uint256 indexed taskId, address indexed evaluator)',
  'event DisputeRaised(uint256 indexed taskId, address indexed raisedBy, bytes32 evidenceHash, uint64 disputeDeadline)',
  'event DisputeResolved(uint256 indexed taskId, bool passed, bytes32 rationaleHash)',
  'event DisputeExpired(uint256 indexed taskId, bool passed)',
  'event TaskCompleted(uint256 indexed taskId, address indexed solver, uint256 bounty)',
  'event TaskRefunded(uint256 indexed taskId, address indexed requester, uint256 bounty)',
  'event TaskCancelled(uint256 indexed taskId)',

  'error ZeroAddress()',
  'error NoSuchTask()',
  'error WrongMode()',
  'error WrongStatus()',
  'error NotRequester()',
  'error NotSolver()',
  'error NotParty()',
  'error NotArbiter()',
  'error SelfSolve()',
  'error SelfEvaluation()',
  'error ArbiterConflict()',
  'error ScoreTooLow(uint256 have, uint256 need)',
  'error ZeroBounty()',
  'error BadChallengeWindow()',
  'error EmptySubmission()',
  'error BadCommitment()',
  'error BadSignature()',
  'error DeadlinePassed()',
  'error NotExpired()',
  'error DisputeActive()',
])

// ------------------------------------------------------------------- EIP-712

export const VERDICT_TYPES = {
  Verdict: [
    { name: 'taskId', type: 'uint256' },
    { name: 'solver', type: 'address' },
    { name: 'submissionHash', type: 'bytes32' },
    { name: 'passed', type: 'bool' },
    { name: 'rationaleHash', type: 'bytes32' },
    { name: 'deadline', type: 'uint64' },
  ],
} as const

export type Verdict = {
  taskId: bigint
  solver: Address
  submissionHash: Hex
  passed: boolean
  rationaleHash: Hex
  /** `getTask(taskId).deadline` while Submitted: the last second it is accepted. */
  deadline: bigint
}

export type EscrowV2Ref = { chainId: number; address: Address }

export function verdictDomain(escrow: EscrowV2Ref) {
  return {
    name: 'VerifiedTaskEscrow',
    version: '2',
    chainId: escrowV2Chain(escrow.chainId).id,
    verifyingContract: escrow.address,
  } as const
}

export function escrowV2DomainSeparator(escrow: EscrowV2Ref): Hex {
  return domainSeparator({ domain: verdictDomain(escrow) })
}

/** An indeterminate grade (`passed: null`) is not a verdict and must never be
 *  coerced into one. Checked at run time because grades arrive as JSON. */
function assertDeterminate(passed: unknown): asserts passed is boolean {
  if (typeof passed !== 'boolean') {
    throw new Error(`indeterminate verdict: passed must be true or false, got ${String(passed)}`)
  }
}

/** Pass directly to any signer's `signTypedData`. */
export function verdictTypedData(escrow: EscrowV2Ref, verdict: Verdict) {
  assertDeterminate(verdict.passed)
  return {
    domain: verdictDomain(escrow),
    types: VERDICT_TYPES,
    primaryType: 'Verdict',
    message: verdict,
  } as const
}

/** Equals the contract's `verdictDigest`. */
export function verdictDigest(escrow: EscrowV2Ref, verdict: Verdict): Hex {
  return hashTypedData(verdictTypedData(escrow, verdict))
}

const MAX_S = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

/**
 * Would the contract accept this ECDSA verdict at `nowSeconds`?
 *
 * Fail-closed: malformed input answers false, never throws. `verdict` must be
 * built from chain state (`getTask`), not from the signer's own claims, or this
 * only proves the evaluator signed something.
 *
 * ECDSA only. An evaluator that is a smart account (ERC-1271) answers false
 * here, since checking one needs an RPC; the contract itself accepts both.
 */
export async function verifyVerdictSignature(input: {
  escrow: EscrowV2Ref
  verdict: Verdict
  evaluator: Address
  signature: Hex
  nowSeconds: bigint
}): Promise<boolean> {
  const { escrow, verdict, evaluator, signature, nowSeconds } = input
  try {
    if (nowSeconds > verdict.deadline) return false
    // The two forms viem recovers and the contract rejects: v of 0/1, high s.
    if (size(signature) !== 65) return false
    const v = parseInt(signature.slice(-2), 16)
    if (v !== 27 && v !== 28) return false
    if (BigInt(parseSignature(signature).s) > MAX_S) return false

    const recovered = await recoverTypedDataAddress({ ...verdictTypedData(escrow, verdict), signature })
    return isAddressEqual(recovered, evaluator)
  } catch {
    return false
  }
}

// ------------------------------------------------------------------ calldata

const abi = VERIFIED_ESCROW_V2_ABI

export const encodePostEvaluatedTask = (t: {
  bounty: bigint
  minScore: bigint
  specHash: Hex
  evaluator: Address
  challengeWindow: bigint
}): Hex =>
  encodeFunctionData({
    abi,
    functionName: 'postEvaluatedTask',
    args: [t.bounty, t.minScore, t.specHash, t.evaluator, t.challengeWindow],
  })

export const encodeClaimTask = (taskId: bigint): Hex =>
  encodeFunctionData({ abi, functionName: 'claimTask', args: [taskId] })

export const encodeSubmitWork = (taskId: bigint, submissionHash: Hex): Hex =>
  encodeFunctionData({ abi, functionName: 'submitWork', args: [taskId, submissionHash] })

export function encodeSubmitVerdict(
  verdict: Pick<Verdict, 'taskId' | 'passed' | 'rationaleHash'>,
  signature: Hex,
): Hex {
  assertDeterminate(verdict.passed)
  return encodeFunctionData({
    abi,
    functionName: 'submitVerdict',
    args: [verdict.taskId, verdict.passed, verdict.rationaleHash, signature],
  })
}

export const encodeRaiseDispute = (taskId: bigint, evidenceHash: Hex): Hex =>
  encodeFunctionData({ abi, functionName: 'raiseDispute', args: [taskId, evidenceHash] })

export const encodeFinalizeTask = (taskId: bigint): Hex =>
  encodeFunctionData({ abi, functionName: 'finalizeTask', args: [taskId] })

export const encodeEvaluatorTimeout = (taskId: bigint): Hex =>
  encodeFunctionData({ abi, functionName: 'evaluatorTimeout', args: [taskId] })
