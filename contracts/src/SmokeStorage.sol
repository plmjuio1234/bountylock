// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

contract SmokeStorage {
    uint256 public value;

    constructor(uint256 initialValue) {
        value = initialValue;
    }

    function setValue(uint256 nextValue) external {
        value = nextValue;
    }
}
