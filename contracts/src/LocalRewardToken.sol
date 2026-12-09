// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/ERC20.sol";

contract LocalRewardToken is ERC20 {
    constructor(address initialHolder, uint256 initialSupply) ERC20("BountyLock Local Token", "BLT") {
        _mint(initialHolder, initialSupply);
    }
}
