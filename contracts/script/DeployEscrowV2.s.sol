// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {VerifiedTaskEscrowV2} from "../src/VerifiedTaskEscrowV2.sol";

/// @notice Deploys ONLY VerifiedTaskEscrowV2, wired to an existing token and
///         credit registry. V1 and every task escrowed in it are untouched.
///
/// !!! WARNING: TESTNET ONLY. DO NOT DEPLOY TO ANY MAINNET. !!!
///     This contract has not been audited and must not hold real money. The
///     script reverts unless the chain is Base Sepolia (84532) or a local
///     anvil (31337). Do not remove that check to "just try" mainnet.
///
/// Usage (run from contracts/):
///   forge script script/DeployEscrowV2.s.sol \
///     --rpc-url https://sepolia.base.org --broadcast \
///     --private-key $DEPLOYER_PRIVATE_KEY
///
///   Local: the same with --rpc-url http://127.0.0.1:8545
///
/// Env:
///   MOCK_USDC_ADDRESS        existing test USDC contract
///   CREDIT_REGISTRY_ADDRESS  existing AgentCreditRegistry contract
///   ORACLE_ADDRESS           becomes the dispute arbiter; it can then never be
///                            requester, solver or evaluator of an evaluated task
contract DeployEscrowV2 is Script {
    uint256 internal constant BASE_SEPOLIA = 84532;
    uint256 internal constant ANVIL = 31337;

    error UnsupportedChain(uint256 chainId);
    error NotAContract(address target);

    function run() external {
        if (block.chainid != BASE_SEPOLIA && block.chainid != ANVIL) revert UnsupportedChain(block.chainid);

        address usdc = vm.envAddress("MOCK_USDC_ADDRESS");
        address registry = vm.envAddress("CREDIT_REGISTRY_ADDRESS");
        address arbiter = vm.envAddress("ORACLE_ADDRESS");
        // Both are immutable: an address from another chain would deploy cleanly
        // and then fail on every call.
        if (usdc.code.length == 0) revert NotAContract(usdc);
        if (registry.code.length == 0) revert NotAContract(registry);

        vm.startBroadcast();
        VerifiedTaskEscrowV2 escrow = new VerifiedTaskEscrowV2(usdc, registry, arbiter);
        vm.stopBroadcast();

        console.log("VerifiedTaskEscrowV2: ", address(escrow));
        console.log("  chain id:           ", block.chainid);
        console.log("  usdc:               ", usdc);
        console.log("  registry:           ", registry);
        console.log("  arbiter:            ", arbiter);
    }
}
