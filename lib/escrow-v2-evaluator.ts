/**
 * Handsel as the evaluator of a VerifiedTaskEscrowV2 task — the pure core.
 *
 * Maps a grade onto the EIP-712 verdict the escrow accepts, or onto the
 * decision not to produce one. The verdict is returned UNSIGNED: the escrow
 * accepts only the task's assigned evaluator, and the task fields here come
 * from the caller, so signing them with a server key would let a caller obtain
 * a signed verdict on a task it does not evaluate. The evaluator must compare
 * these fields with `getTask` before signing.
 */
import { isAddress, keccak256, toBytes, type Address, type Hex } from 'viem'
import { canonicalJson, contentHashOf } from '@/lib/attestation'
import {
  escrowV2Chain,
  verdictDigest,
  verdictTypedData,
  type EscrowV2Ref,
  type Verdict,
} from '@/lib/onchain/verified-task-v2'
import type { HandselGrade } from '@/lib/taskmarket-evaluator'

export type V2TaskRef = {
  escrow: EscrowV2Ref
  taskId: bigint
  solver: Address
  submissionHash: Hex
  deadline: bigint
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/

function uint(value: unknown, bits: number): bigint | null {
  const text = String(value ?? '')
  if (!/^\d{1,78}$/.test(text)) return null
  const n = BigInt(text)
  return n < 1n << BigInt(bits) ? n : null
}

/** Read the escrow task out of a request body. `submissionHash` must be the
 *  hash of the deliverable being graded, otherwise the verdict would name work
 *  nobody looked at. */
export function parseV2Task(
  body: Record<string, unknown>,
  deliverable: string,
  nowSeconds: bigint,
): { task: V2TaskRef } | { error: string } {
  const chainId = Number(body.chainId)
  try {
    escrowV2Chain(chainId)
  } catch (error) {
    return { error: (error as Error).message }
  }
  const { escrowAddress, solver, submissionHash } = body
  if (typeof escrowAddress !== 'string' || !isAddress(escrowAddress, { strict: false })) {
    return { error: 'escrowAddress must be an address' }
  }
  if (typeof solver !== 'string' || !isAddress(solver, { strict: false })) {
    return { error: 'solver must be an address' }
  }
  const taskId = uint(body.taskId, 256)
  if (taskId === null) return { error: 'taskId must be a decimal uint256' }
  const deadline = uint(body.deadline, 64)
  if (deadline === null) return { error: 'deadline must be a decimal uint64 (getTask(taskId).deadline)' }
  if (nowSeconds > deadline) return { error: 'the verdict deadline has passed' }
  if (typeof submissionHash !== 'string' || !BYTES32_RE.test(submissionHash)) {
    return { error: 'submissionHash must be bytes32' }
  }
  if (submissionHash.toLowerCase() !== contentHashOf({ text: deliverable })) {
    return { error: 'submissionHash is not the keccak256 of the deliverable (UTF-8)' }
  }
  return {
    task: {
      escrow: { chainId, address: escrowAddress as Address },
      taskId,
      solver: solver as Address,
      submissionHash: submissionHash.toLowerCase() as Hex,
      deadline,
    },
  }
}

const noVerdict = (why: string) => ({
  submit: false as const,
  fallback: 'evaluatorTimeout' as const,
  reason: `no verdict — ${why}`,
})

/** Only a real boolean becomes a verdict, and only a pass with a signed proof
 *  becomes a pass. Anything else submits nothing; after the deadline the
 *  escrow's `evaluatorTimeout()` refunds the requester. */
export function toV2Decision(input: {
  grade: HandselGrade
  task: V2TaskRef
  spec: string
  gradedAt: string
  nowSeconds: bigint
}) {
  const { grade, task, spec, gradedAt, nowSeconds } = input
  if (typeof grade.passed !== 'boolean') {
    return noVerdict(`grading did not run (${grade.reason || 'no reason given'})`)
  }
  const proofHash = grade.proof?.contentHash
  if (grade.passed && (!proofHash || !BYTES32_RE.test(proofHash))) {
    return noVerdict('the deliverable passed but no signed work proof was issued')
  }
  if (nowSeconds > task.deadline) return noVerdict('the verdict deadline passed while grading')

  // Returned in full, so anyone can recompute the rationaleHash that goes on-chain.
  const rationale = {
    schema: 'handsel.escrow-v2-rationale.v1',
    passed: grade.passed,
    reason: grade.reason,
    specHash: contentHashOf({ text: spec }),
    submissionHash: task.submissionHash,
    ...(grade.passed ? { proofId: grade.proof!.id } : {}),
    gradedAt,
  }
  const verdict: Verdict = {
    taskId: task.taskId,
    solver: task.solver,
    submissionHash: task.submissionHash,
    passed: grade.passed,
    rationaleHash: keccak256(toBytes(canonicalJson(rationale))),
    deadline: task.deadline,
  }
  const typedData = verdictTypedData(task.escrow, verdict)
  return {
    submit: true as const,
    reason: grade.reason,
    call: 'submitVerdict(uint256 taskId, bool passed, bytes32 rationaleHash, bytes evaluatorSig)',
    rationale,
    // uint256 and uint64 as decimal strings: JSON has no bigint.
    typedData: {
      ...typedData,
      message: { ...verdict, taskId: String(verdict.taskId), deadline: String(verdict.deadline) },
    },
    digest: verdictDigest(task.escrow, verdict),
  }
}
