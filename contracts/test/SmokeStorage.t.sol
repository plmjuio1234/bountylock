// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {SmokeStorage} from "../src/SmokeStorage.sol";

contract SmokeStorageTest {
    function testStoresInitialValue() external {
        SmokeStorage smoke = new SmokeStorage(42);
        require(smoke.value() == 42, "initial value not stored");
    }

    function testUpdatesValue() external {
        SmokeStorage smoke = new SmokeStorage(0);
        smoke.setValue(7);
        require(smoke.value() == 7, "value not updated");
    }
}
