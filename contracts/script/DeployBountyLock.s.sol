// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BountyLock} from "../src/BountyLock.sol";
import {LocalRewardToken} from "../src/LocalRewardToken.sol";

interface DeployVm {
    function envUint(string calldata key) external returns (uint256);
    function addr(uint256 privateKey) external returns (address);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
}

contract DeployBountyLock {
    DeployVm private constant vm = DeployVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external {
        uint256 privateKey = vm.envUint("ANVIL_PRIVATE_KEY");
        address deployer = vm.addr(privateKey);
        vm.startBroadcast(privateKey);
        LocalRewardToken token = new LocalRewardToken(deployer, 1_000_000 ether);
        new BountyLock(token);
        vm.stopBroadcast();
    }
}
