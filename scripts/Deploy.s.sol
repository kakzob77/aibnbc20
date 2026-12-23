// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../contracts/Aibnbc20Inscriptions.sol";

interface Vm {
    function envAddress(string calldata name) external returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// Deploy Aibnbc20Inscriptions. Usage (see docs/DEPLOY_RUNBOOK.md):
///   OPERATOR_SIGNER_ADDRESS=0x... forge script scripts/Deploy.s.sol \
///     --rpc-url https://bsc-dataseed.binance.org --broadcast \
///     --private-key $DEPLOYER_PRIVATE_KEY
/// Deployer wallet needs ~0.0002 BNB. Operator signer needs NO BNB.
contract Deploy {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function run() external returns (Aibnbc20Inscriptions token) {
        address operatorSigner = vm.envAddress("OPERATOR_SIGNER_ADDRESS");
        vm.startBroadcast();
        token = new Aibnbc20Inscriptions(operatorSigner);
        vm.stopBroadcast();
    }
}
