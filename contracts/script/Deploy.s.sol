// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {SmokeStorage} from "../src/SmokeStorage.sol";

interface Vm {
    function envUint(string calldata key) external returns (uint256);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
}

contract Deploy {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external {
        vm.startBroadcast(vm.envUint("ANVIL_PRIVATE_KEY"));
        new SmokeStorage(42);
        vm.stopBroadcast();
    }
}
