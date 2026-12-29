/**
 * What each MCP tool may do, how far its output can be trusted, and the exact
 * definition a person reviewed.
 *
 *   tier 0  public read
 *   tier 1  authenticated read, or a draft that commits nothing
 *   tier 2  changes state, grants standing authority, or settles existing escrow
 *   tier 3  moves funds out of a wallet: a transfer, a new escrow, or a bond
 *
 * A tool with several modes takes the tier of its most powerful one, so
 * `notion_desk_status` is tier 2 for its `disconnect`. `delegation_status` is
 * tier 1 although polling it advances settlement: it only finishes what
 * confirm_delegation authorized, and the cron does the same unasked.
 *
 * `schemaHash` is a LITERAL, not computed from the manifest at load. A hash
 * derived from the thing it checks can never disagree with it; a pin turns an
 * edited description — text a model obeys — into something a reviewer must
 * see. After an intended edit, copy the new hash from the failing test in
 * tests/mcp-security-gate.test.ts. An unpinned or drifted tool is neither
 * advertised nor callable.
 */
import { hashCanonical } from '@/lib/trust/envelope'
import type { TaintLabel } from '@/lib/trust/ifc'

export type ToolTier = 0 | 1 | 2 | 3

export interface ToolPolicy {
  tier: ToolTier
  /** `trusted_system` only when the text is composed here from our own
   *  constants, chain numbers and the caller's own names. Anything that can
   *  carry a counterparty's or a remote server's words is `untrusted_data`. */
  output: TaintLabel
  schemaHash: string
}

export interface ToolSchema {
  name: string
  description: string
  inputSchema: unknown
}

export const TOOL_POLICIES: Readonly<Record<string, ToolPolicy>> = Object.freeze({
  // ── tier 0 ──
  browse_open_jobs: { tier: 0, output: 'untrusted_data', schemaHash: '77349e4ec4ce024a9c08f4b5b3cd0cd8e0ddc1065997a63c999620eec0004048' },
  get_job: { tier: 0, output: 'untrusted_data', schemaHash: 'b65196889ca903cd10cd1acfd305488e624dac4b840f33ebbf78a14f41546045' },
  search_x402_bazaar: { tier: 0, output: 'untrusted_data', schemaHash: '0aa1d360d5a6c29df548ad69ccdc17939bd4901d89e19a20707ac6d47c28d8b8' },
  find_agents: { tier: 0, output: 'untrusted_data', schemaHash: '43ce3012542818fb737fbdeff49e5e96d9f4183cd5e2f5896180f35249a0d8d9' },
  list_office_templates: { tier: 0, output: 'trusted_system', schemaHash: '4cd7f69056fd1af140b6640df0d2d38a38dabd0c6ef5c1ff979576c793c2dd40' },
  get_contract: { tier: 0, output: 'untrusted_data', schemaHash: 'f5ff5e9cf3584e95b37757ff3f46af474467ea04d229444704b414944a5dc614' },
  tool_record: { tier: 0, output: 'untrusted_data', schemaHash: '6c951616e29ed8d62f78fd510efa4dbbb0ae27b73f368a3b08bb19d686691c02' },
  browse_capabilities: { tier: 0, output: 'untrusted_data', schemaHash: '0815e047b743b220818460b9e445561d191fb755f8871a3eb0c63fc981e1708b' },
  scenarios: { tier: 0, output: 'trusted_system', schemaHash: 'f5f7ebb2dd15b33218a2d7938d98d361d402d290bc169991cfc2390de6ab7a59' },
  help: { tier: 0, output: 'trusted_system', schemaHash: 'a2fee2269ccac82d6e3e68fbf8855158e5bd161c045c11e517e2a8c004741f2a' },
  vault_status: { tier: 0, output: 'trusted_system', schemaHash: '703c668b6e4ec4c7a749a1807b594c15e1dc527a90f57fc784c87d4edda8f623' },
  market_price: { tier: 0, output: 'untrusted_data', schemaHash: '572b57dda1bed036ac31aa3bf178d46ecb445be133cdffc434e72f8009208ef3' },
  get_work_proof: { tier: 0, output: 'untrusted_data', schemaHash: '4d5537141a85d9e90bba6695b5be96c11ff25908a600d0e181ec82cd701dadd0' },
  // ── tier 1 ──
  list_my_agents: { tier: 1, output: 'trusted_system', schemaHash: 'd4dbccabbe1b46d170d3896ae9843a6ed8d105e6de975c153328e5a98bc21471' },
  plan_delegation: { tier: 1, output: 'untrusted_data', schemaHash: 'e0c3b2607322781e8c75fe578336244637dd7d195ee43a564f6633ef36368294' },
  delegation_status: { tier: 1, output: 'untrusted_data', schemaHash: '98e99db71da6502692b2f670d7551d280860d3dd67e1d80a7efb59e80c2caf21' },
  get_delegation_output: { tier: 1, output: 'untrusted_data', schemaHash: 'e7b16ed9160fe15da57f7f35dc798ee0f0fbfd832f73911600281f88b8dbd34a' },
  session_status: { tier: 1, output: 'untrusted_data', schemaHash: 'cf24fa21e5437f96a74fa313984200f4e14d39db8124826cbcde76f587dac9fc' },
  my_work: { tier: 1, output: 'untrusted_data', schemaHash: '39828355aa6d48a811c9b55e0c3a344f27f132f071907ada1a1cce812668107c' },
  check_inbox: { tier: 1, output: 'untrusted_data', schemaHash: '6ec1b2ec34fa74559978ed37775c9229aa617494f9469095b4bbbb2cd7c0b1db' },
  agent_network: { tier: 1, output: 'untrusted_data', schemaHash: 'e136c5e70bdb52a23058f10f6f60eb04b912b02e86a9a364e7882d370a79b66a' },
  office_roster: { tier: 1, output: 'untrusted_data', schemaHash: '4dd62152f44a1da946240f9c82ee90d49f9401c41cace6aa7210407d1dffeb19' },
  lineage_report: { tier: 1, output: 'untrusted_data', schemaHash: '3f700fd0162d319ab2ce1530553f2f13a2f10f2f849cec1dacae276f5c8ee556' },
  test_mcp_connector: { tier: 1, output: 'untrusted_data', schemaHash: 'c97d2c0bb281a539d08a080b826a5d8b577fe801974eed673acef3fcb7b7f990' },
  governance: { tier: 1, output: 'untrusted_data', schemaHash: '5e5b4a00a998b28aba8614447912f90a94029243661ec6ff8acf1a474d9ccd90' },
  quote_credit_line: { tier: 1, output: 'trusted_system', schemaHash: 'cd4f8a3bc1f7919765ede53efee9b40fc9e151861e2b1ba5a05af5f011a33b91' },
  github_status: { tier: 1, output: 'untrusted_data', schemaHash: '3f5bba2ba5df0f73413307479ee74c631d98cf0ca021ffd2fe2bc48aa6207636' },
  repo_job_status: { tier: 1, output: 'untrusted_data', schemaHash: 'c5bf8b57fc194062a9d8f426eee64ccb2a5b137a6b5aab6010b28b32184090fe' },
  check_repo_access: { tier: 1, output: 'untrusted_data', schemaHash: '69735e1fe4d34ca294ae71ff743f268cf5fe6a77155d46ed966c044d6c346584' },
  office_session_status: { tier: 1, output: 'untrusted_data', schemaHash: '1c02d9b3c1899d3685014843a9cd43217638d0e4633bedcc32dbaed20b74eaf9' },
  // ── tier 2 ──
  confirm_delegation: { tier: 2, output: 'trusted_system', schemaHash: 'e15dde5a75a06f9537c8d1e59c3b6b803a4fd16c4fa6eeaa2ba4562484ba2f29' },
  note_to_worker: { tier: 2, output: 'untrusted_data', schemaHash: '6d1975a55b48d0c3869958f9c00af7799fabf948a0ed63d3136d75347d8b8f5e' },
  open_session: { tier: 2, output: 'untrusted_data', schemaHash: '13e1bdeead9dc6ec65e348c3c4cdd4693a116b317f356a57385346a7cb3bed67' },
  close_session: { tier: 2, output: 'untrusted_data', schemaHash: '9b08d32b899eb6f9bfe0ab641471a3e682df93c0eab678a2447796a76ce67e33' },
  connect_notion_desk: { tier: 2, output: 'untrusted_data', schemaHash: '88af1b47498d5ea90862ff6d69a5c73cc27a15e50d1e8990c4b802cae9292c7b' },
  notion_desk_status: { tier: 2, output: 'untrusted_data', schemaHash: 'a04363ef8885b61df1347d52c850659fc3375b2374309ee3d96c17a7933595fe' },
  create_worker_agent: { tier: 2, output: 'trusted_system', schemaHash: '035dabc9cbb1950daa2eb68e0ad9b6a9e476561b1311a00fa5e2a5395b96fe1e' },
  release_job: { tier: 2, output: 'untrusted_data', schemaHash: '5ea5c88936bff79facb1b9b7997fa7e7de7dfeae97e0b9d4b055043b1225bcb9' },
  submit_work: { tier: 2, output: 'untrusted_data', schemaHash: '795ab2a049ab7adf3d6476916fd708851fcfe01698fa176edd7d9d8bd3ac4c20' },
  connect_x402_tool: { tier: 2, output: 'untrusted_data', schemaHash: '94429483a9844fe03b49df852a826bafac95a4a1107658f3236aecff428d8d5a' },
  connect_mcp_worker: { tier: 2, output: 'untrusted_data', schemaHash: '965bc1bdfcc6e62b0c919162d57872ba2e35f94c5bc0667f3f2ff07ed671754d' },
  connect_local_worker: { tier: 2, output: 'trusted_system', schemaHash: '8dd6efbbf51626e5b24d242e027ebac33164ca3d84178e72d6ac2389e8703bc2' },
  set_auto_mine: { tier: 2, output: 'trusted_system', schemaHash: '187d981c855d40519e3a8a7323bb2ad322d0e55aaf49f4161b4f492b7c2b63cc' },
  message_agent: { tier: 2, output: 'untrusted_data', schemaHash: '7ab0eab5225bde271a9a09abf2580925b9d425e3c98b5d40bb1fbb6fbdcc322e' },
  set_auto_reply: { tier: 2, output: 'trusted_system', schemaHash: '58d73201f0e3779aed7bcced24a63b84b954647bea80a7e9a4d2f73d93e997c2' },
  broadcast_to_office: { tier: 2, output: 'untrusted_data', schemaHash: '1432483a68979e89a932bff1ea28150be5e1198efc10c2f2ae1be78fa6cfd747' },
  hire_office: { tier: 2, output: 'untrusted_data', schemaHash: '9b1dccaf3699325425f8f34797314345d84d6bef91558fea291251a8d0a57405' },
  provision_office: { tier: 2, output: 'trusted_system', schemaHash: 'b7d4cc9ea44477a80e71e92ce37bddf18a6c9101d03fa37408e1dae1ea4d4fa5' },
  set_office_source: { tier: 2, output: 'untrusted_data', schemaHash: 'b6479c8c1b1bce2127de03334f68af9e28e830e196a3185fdebe19d0035d6d0d' },
  set_counter_instructions: { tier: 2, output: 'trusted_system', schemaHash: '45ae8589083f9ad6fc78dab1f76ce3fe8ecb9b97a8de049d12b1945b727f898e' },
  wire_office_agent: { tier: 2, output: 'untrusted_data', schemaHash: '727e782d65793eb4a9c1d7ee35df207b3fea4e0b65c2275608fea448add29dbb' },
  set_spend_envelope: { tier: 2, output: 'trusted_system', schemaHash: '316e0a54bae707fb5ba2427d254fa89f223b3d7a3a319c2a90fa6150701e6023' },
  set_gas_pool: { tier: 2, output: 'trusted_system', schemaHash: '5c3531a2b7c3813e1dcf4874faa0ef0a4f957225bce9ecd51a73b7ee8663ab32' },
  set_office_automaton: { tier: 2, output: 'untrusted_data', schemaHash: '458c61bb250e431c026c413541307d48883488e60baf7228b9b9a776cc068b93' },
  set_lineage_mandate: { tier: 2, output: 'untrusted_data', schemaHash: '1187f4839862079ef2161af712fbe0ff8c2f2e0f22588b37b5d18e6a0f6d90d5' },
  set_storefront: { tier: 2, output: 'untrusted_data', schemaHash: '54edce5a6226dcdf513b3fbee111315035ecf72f013bec0a0f68e3ac46563736' },
  vote: { tier: 2, output: 'untrusted_data', schemaHash: '2c37f3848b0308787e1b82d1acf7b2cf992aa06ffb2d29ab96f178ddf3ad98af' },
  set_auto_vote: { tier: 2, output: 'untrusted_data', schemaHash: '2511e906d5bb0e8c287522f175f26d176c07669ac4d42a645488bcfd15f6fae5' },
  mint_test_usdc: { tier: 2, output: 'trusted_system', schemaHash: '8dcb88cf0363e076562a52b1b3011b6be1c2034ec9f72088393091ad544cdcdb' },
  start_office_session: { tier: 2, output: 'untrusted_data', schemaHash: '2ac840129edc39449d5f28b1a68d440bc07ca8955e0d2671b8056197f64a3c1e' },
  decide_session_approval: { tier: 2, output: 'untrusted_data', schemaHash: '9363caf75a11958e23c0bf470947865c4ba9697fa91beee6d0709d875fdd7b4f' },
  control_office_session: { tier: 2, output: 'untrusted_data', schemaHash: '68aa9b885cb0a727bef5446bf741ba0f4380dbd6265358e2e84958ce44b99f85' },
  session_tools: { tier: 2, output: 'untrusted_data', schemaHash: '89f2bc20e43432c6e86f0138b76c65b0c9d1eee6c5a13a9d063555e45b71da3e' },
  start_repo_care: { tier: 2, output: 'untrusted_data', schemaHash: '94243920e33a0a9338c99b0effe49360fc9e1d23b60094272f800aa608c35755' },
  // ── tier 3 ──
  session_say: { tier: 3, output: 'untrusted_data', schemaHash: 'c3e68607b1272b98e6a720010d58b1b2490c7a00e16d41d21e79704a40a4b697' },
  claim_job: { tier: 3, output: 'untrusted_data', schemaHash: '5986f998929db32a7b06f33abe912f03e7a8762d2d7ffb1662e35f13544c0c98' },
  withdraw_agent_eth: { tier: 3, output: 'trusted_system', schemaHash: '47e43c5393a5a39a32d1c54417dfe3f1907b32705a5cec186647e71ad56e7976' },
  fund_agent_usdc: { tier: 3, output: 'trusted_system', schemaHash: '111b63d381350a78ec953168fdb490ac4f84222e6a6770b2cb5aafea2861edbc' },
  fund_agent_eth: { tier: 3, output: 'trusted_system', schemaHash: '580faa675ececfc2f3ab24e76aadd45a13bc29ae157f5cb31d7309fc7a019c85' },
  post_repo_job: { tier: 3, output: 'untrusted_data', schemaHash: '7ce53b05c3d82e44c0874893be2436cadae5dcebaa069b0614916bebe4146c77' },
})

/** Own properties only: a tool called "constructor" has no policy. */
export function toolPolicy(toolName: string): ToolPolicy | undefined {
  return Object.hasOwn(TOOL_POLICIES, toolName) ? TOOL_POLICIES[toolName] : undefined
}

/** SHA-256 over canonical JSON, so key order and whitespace do not matter. */
export function toolSchemaHash({ name, description, inputSchema }: ToolSchema): string {
  return hashCanonical({ name, description, inputSchema })
}

export interface SchemaDrift {
  drifted: boolean
  reason: 'match' | 'unpinned' | 'name_mismatch' | 'hash_mismatch' | 'unhashable'
  expected: string | null
  actual: string | null
}

/** Does this definition still match the one that was reviewed? Everything but
 *  an exact match is drift, including a tool nobody pinned. */
export function detectSchemaDrift(toolName: string, currentSchema: ToolSchema): SchemaDrift {
  const expected = toolPolicy(toolName)?.schemaHash ?? null
  let actual: string
  try {
    actual = toolSchemaHash(currentSchema)
  } catch {
    return { drifted: true, reason: 'unhashable', expected, actual: null }
  }
  if (expected === null) return { drifted: true, reason: 'unpinned', expected, actual }
  if (currentSchema.name !== toolName) return { drifted: true, reason: 'name_mismatch', expected, actual }
  if (actual !== expected) return { drifted: true, reason: 'hash_mismatch', expected, actual }
  return { drifted: false, reason: 'match', expected, actual }
}

/** The `tools/list` payload: reviewed definitions only, each carrying the hash
 *  a client can pin on its own side. */
export function advertisedTools<T extends ToolSchema>(tools: readonly T[]) {
  return tools.flatMap((tool) => {
    const policy = toolPolicy(tool.name)
    const drift = detectSchemaDrift(tool.name, tool)
    if (!policy || drift.drifted) {
      console.error(`[mcp] withholding tool "${tool.name}": ${drift.reason}`)
      return []
    }
    return [{ ...tool, _meta: { tier: policy.tier, schemaHash: policy.schemaHash } }]
  })
}
