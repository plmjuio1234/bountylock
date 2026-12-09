# BountyLock contract interface

`BountyLock` is deployed once per configured, standard ERC-20 reward token. Build from `contracts/` with `forge build`; Foundry writes the machine-readable ABI to `out/BountyLock.sol/BountyLock.json` (`.abi`). The local deployment script writes the corresponding test token artifact to `out/LocalRewardToken.sol/LocalRewardToken.json`.

Token safety uses the vendored OpenZeppelin Contracts **v5.4.0** `IERC20` and `SafeERC20` sources in `lib/openzeppelin-contracts/`; the local test token extends its `ERC20` implementation. `contracts/lib/openzeppelin-contracts/package.json` records the pinned version.

Amounts are token base units. The contract rejects zero amounts, zero project/report IDs, zero report hashes, and deadlines at or before the acceptance block timestamp. Project IDs are caller-supplied unique `bytes32` values. Report IDs are unique within a project; `reportKey(projectId, reportId)` is the deterministic `keccak256(abi.encode(projectId, reportId))` key.

## Functions

```solidity
constructor(IERC20 rewardToken_)
IERC20 rewardToken()
createProject(bytes32 projectId, address[3] reviewers)
depositProjectFunds(bytes32 projectId, uint256 amount)
acceptReportAndReserve(bytes32 projectId, bytes32 reportId, address researcher, bytes32 reportHash, uint256 amount, uint64 deadline)
castVote(bytes32 projectId, bytes32 reportId, bool approved)
withdrawAvailable(bytes32 projectId, uint256 amount)
getProject(bytes32 projectId) returns (Project)
getReport(bytes32 projectId, bytes32 reportId) returns (Report)
getVote(bytes32 projectId, bytes32 reportId, address reviewer) returns (Vote)
reportKey(bytes32 projectId, bytes32 reportId) returns (bytes32)
```

`createProject` assigns `msg.sender` as immutable project owner and records exactly three nonzero, distinct reviewers. A project owner can deposit approved ERC-20 tokens and can withdraw only its available balance. Deposits compare the contract's balance delta with the requested amount; transfer-fee or otherwise non-standard transfer behavior reverts.

Only the project owner can accept a report. Acceptance requires a positive amount within available funds and reserves it immediately; there is no contract call for off-chain report submission. The report binds `projectId`, `reportId`, `researcher`, `reportHash`, amount, and deadline. Report IDs cannot be accepted twice within the same project.

Only one of the three assigned reviewers may cast one vote per report. The boolean `approved` is the reviewer's decision. Two approvals set status to `Paid` and transfer the reserved tokens to the researcher. Two rejections set status to `Rejected` and move the reserve back to that project's available balance. No external refund is made. A 1-1 split remains pending for the third vote. Deadline passage does not change status or unlock funds; the assigned reviewers may still vote later. A settled report cannot be voted on or settled a second time.

### Returned struct field order

```solidity
struct Project {
    address owner;
    address[3] reviewers;
    uint256 availableBalance;
    uint256 reservedBalance;
    bool exists;
}

struct Report {
    address researcher;
    bytes32 reportHash;
    uint256 amount;
    uint64 deadline;
    uint8 approvals;
    uint8 rejections;
    ReportStatus status;
    bool exists;
}
```

`ReportStatus` ABI values: `0 None` (unknown report), `1 Pending`, `2 Paid`, `3 Rejected`. `Vote` ABI values: `0 None`, `1 Approve`, `2 Reject`. An unknown project makes `getProject` revert; an unknown report returns its all-zero/default struct from `getReport`.

## Events

| Event | Indexed fields | Non-indexed fields |
| --- | --- | --- |
| `ProjectCreated(bytes32 projectId, address owner, address reviewer0, address reviewer1, address reviewer2)` | `projectId`, `owner` | `reviewer0`, `reviewer1`, `reviewer2` |
| `ProjectFundsDeposited(bytes32 projectId, address from, uint256 amount, uint256 availableBalance)` | `projectId`, `from` | `amount`, `availableBalance` |
| `FundsWithdrawn(bytes32 projectId, address owner, uint256 amount, uint256 availableBalance)` | `projectId`, `owner` | `amount`, `availableBalance` |
| `ReportAccepted(bytes32 projectId, bytes32 reportId, address researcher, bytes32 reportHash, uint256 amount, uint64 deadline)` | `projectId`, `reportId`, `researcher` | `reportHash`, `amount`, `deadline` |
| `VoteCast(bytes32 projectId, bytes32 reportId, address reviewer, bool approved, uint8 approvalCount, uint8 rejectionCount)` | `projectId`, `reportId`, `reviewer` | `approved`, `approvalCount`, `rejectionCount` |
| `ReportSettled(bytes32 projectId, bytes32 reportId, ReportStatus status, address researcher, uint256 amount)` | `projectId`, `reportId` | `status`, `researcher`, `amount` |

## Reverts

Custom errors in `BountyLock` ABI: `ZeroAddress`, `InvalidProjectId`, `InvalidReportId`, `InvalidReportHash`, `InvalidReviewer`, `DuplicateReviewer`, `ProjectAlreadyExists`, `ProjectNotFound`, `ReportAlreadyExists`, `ReportNotFound`, `ReportNotPending`, `NotProjectOwner`, `NotReviewer`, `AlreadyVoted`, `InvalidAmount`, `InvalidDeadline`, `InsufficientAvailableBalance`, `UnsupportedTokenBehavior`, and `ReentrantCall`.

All state-changing actions are direct sender-authorized calls; this interface uses no signatures or relayed nonces.

## Local deployment

Run a local Anvil chain (chain ID `31337`), then:

```sh
cd contracts
ANVIL_PRIVATE_KEY=<local-anvil-account-key> forge script script/DeployBountyLock.s.sol:DeployBountyLock --rpc-url http://127.0.0.1:8545 --broadcast -vv
```

The script deploys `LocalRewardToken` with `1,000,000 * 10^18` BLT to the derived Anvil account and deploys `BountyLock` configured for that token. It does not configure a public network or use a non-local key.
