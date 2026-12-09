// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BountyLock} from "../src/BountyLock.sol";
import {LocalRewardToken} from "../src/LocalRewardToken.sol";
import {ERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/ERC20.sol";

interface Vm {
    function prank(address sender) external;
    function expectRevert(bytes4 revertData) external;
    function warp(uint256 timestamp) external;
}

contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee Token", "FEE") {
        _mint(msg.sender, 1_000);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && value > 0) {
            uint256 fee = value / 10;
            super._update(from, to, value - fee);
            super._update(from, address(0), fee);
        } else {
            super._update(from, to, value);
        }
    }
}

contract BountyLockTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant REVIEWER_1 = address(0xA11CE);
    address private constant REVIEWER_2 = address(0xB0B);
    address private constant REVIEWER_3 = address(0xCAFE);
    address private constant RESEARCHER = address(0xD00D);
    bytes32 private constant PROJECT_ID = bytes32("project-a");
    bytes32 private constant REPORT_ID = bytes32("report-1");
    bytes32 private constant REPORT_HASH = keccak256("private-report-digest");

    LocalRewardToken private token;
    BountyLock private escrow;
    address[3] private reviewers;

    function setUp() public {
        reviewers = [REVIEWER_1, REVIEWER_2, REVIEWER_3];
        token = new LocalRewardToken(address(this), 1_000_000 ether);
        escrow = new BountyLock(token);
        token.approve(address(escrow), type(uint256).max);
        escrow.createProject(PROJECT_ID, reviewers);
    }

    function testFundingAndReservationPreserveProjectAccounting() external {
        escrow.depositProjectFunds(PROJECT_ID, 100);
        escrow.acceptReportAndReserve(PROJECT_ID, REPORT_ID, RESEARCHER, REPORT_HASH, 60, _futureDeadline());

        BountyLock.Project memory project = escrow.getProject(PROJECT_ID);
        require(project.availableBalance == 40, "available balance incorrect");
        require(project.reservedBalance == 60, "reserved balance incorrect");

        vm.expectRevert(BountyLock.InsufficientAvailableBalance.selector);
        escrow.acceptReportAndReserve(PROJECT_ID, bytes32("report-2"), RESEARCHER, REPORT_HASH, 41, _futureDeadline());
    }

    function testDepositRejectsFeeOnTransferToken() external {
        FeeOnTransferToken feeToken = new FeeOnTransferToken();
        BountyLock feeEscrow = new BountyLock(feeToken);
        feeToken.approve(address(feeEscrow), 100);
        feeEscrow.createProject(PROJECT_ID, reviewers);

        vm.expectRevert(BountyLock.UnsupportedTokenBehavior.selector);
        feeEscrow.depositProjectFunds(PROJECT_ID, 100);

        require(feeToken.balanceOf(address(this)) == 1_000, "fee-token transfer was not reverted");
        require(feeToken.balanceOf(address(feeEscrow)) == 0, "fee tokens remained escrowed");
        require(feeEscrow.getProject(PROJECT_ID).availableBalance == 0, "fee-token deposit was recorded");
    }

    function testUnauthorizedActionsAndInvalidProjectInputsRevert() external {
        vm.expectRevert(BountyLock.NotProjectOwner.selector);
        vm.prank(address(0xBAD));
        escrow.depositProjectFunds(PROJECT_ID, 1);

        vm.expectRevert(BountyLock.InvalidProjectId.selector);
        escrow.createProject(bytes32(0), reviewers);

        address[3] memory zeroReviewer = [REVIEWER_1, address(0), REVIEWER_3];
        vm.expectRevert(BountyLock.InvalidReviewer.selector);
        escrow.createProject(bytes32("zero-reviewer"), zeroReviewer);

        address[3] memory duplicateReviewer = [REVIEWER_1, REVIEWER_1, REVIEWER_3];
        vm.expectRevert(BountyLock.DuplicateReviewer.selector);
        escrow.createProject(bytes32("duplicate-reviewer"), duplicateReviewer);

        vm.expectRevert(BountyLock.ProjectAlreadyExists.selector);
        escrow.createProject(PROJECT_ID, reviewers);
    }

    function testZeroAndDuplicateReportInputsRevert() external {
        escrow.depositProjectFunds(PROJECT_ID, 100);

        vm.expectRevert(BountyLock.InvalidReportId.selector);
        escrow.acceptReportAndReserve(PROJECT_ID, bytes32(0), RESEARCHER, REPORT_HASH, 1, _futureDeadline());

        vm.expectRevert(BountyLock.InvalidReportHash.selector);
        escrow.acceptReportAndReserve(PROJECT_ID, REPORT_ID, RESEARCHER, bytes32(0), 1, _futureDeadline());

        vm.expectRevert(BountyLock.ZeroAddress.selector);
        escrow.acceptReportAndReserve(PROJECT_ID, REPORT_ID, address(0), REPORT_HASH, 1, _futureDeadline());

        escrow.acceptReportAndReserve(PROJECT_ID, REPORT_ID, RESEARCHER, REPORT_HASH, 10, _futureDeadline());
        vm.expectRevert(BountyLock.ReportAlreadyExists.selector);
        escrow.acceptReportAndReserve(PROJECT_ID, REPORT_ID, RESEARCHER, REPORT_HASH, 10, _futureDeadline());
    }

    function testTwoApprovalsPayResearcherExactlyOnce() external {
        _fundAndAccept(100, 40);

        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
        vm.prank(REVIEWER_2);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);

        BountyLock.Report memory report = escrow.getReport(PROJECT_ID, REPORT_ID);
        BountyLock.Project memory project = escrow.getProject(PROJECT_ID);
        require(report.status == BountyLock.ReportStatus.Paid, "report not paid");
        require(token.balanceOf(RESEARCHER) == 40, "researcher not paid");
        require(project.availableBalance == 60 && project.reservedBalance == 0, "accounting not settled");

        vm.expectRevert(BountyLock.ReportNotPending.selector);
        vm.prank(REVIEWER_3);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
    }

    function testTwoRejectionsReleaseReserveToProjectAvailableBalance() external {
        _fundAndAccept(100, 40);

        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, false);
        vm.prank(REVIEWER_2);
        escrow.castVote(PROJECT_ID, REPORT_ID, false);

        BountyLock.Report memory report = escrow.getReport(PROJECT_ID, REPORT_ID);
        BountyLock.Project memory project = escrow.getProject(PROJECT_ID);
        require(report.status == BountyLock.ReportStatus.Rejected, "report not rejected");
        require(project.availableBalance == 100 && project.reservedBalance == 0, "reserve not released");
        require(token.balanceOf(address(this)) == 1_000_000 ether - 100, "owner received external refund");
    }

    function testMixedVotesWaitForThirdVoteThenSettleMajority() external {
        _fundAndAccept(100, 40);

        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
        vm.prank(REVIEWER_2);
        escrow.castVote(PROJECT_ID, REPORT_ID, false);

        BountyLock.Report memory report = escrow.getReport(PROJECT_ID, REPORT_ID);
        require(report.status == BountyLock.ReportStatus.Pending, "mixed vote settled early");
        require(escrow.getProject(PROJECT_ID).reservedBalance == 40, "mixed vote unlocked reserve");

        vm.prank(REVIEWER_3);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
        require(escrow.getReport(PROJECT_ID, REPORT_ID).status == BountyLock.ReportStatus.Paid, "majority did not settle");
    }

    function testReviewerCanVoteOnlyOnce() external {
        _fundAndAccept(100, 40);
        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);

        vm.expectRevert(BountyLock.AlreadyVoted.selector);
        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, false);

        vm.expectRevert(BountyLock.NotReviewer.selector);
        vm.prank(address(0xBAD));
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
    }

    function testExpiredDeadlineKeepsReserveUntilReviewersLaterDecide() external {
        _fundAndAccept(100, 40);
        BountyLock.Report memory accepted = escrow.getReport(PROJECT_ID, REPORT_ID);
        vm.warp(uint256(accepted.deadline) + 1);

        require(escrow.getProject(PROJECT_ID).reservedBalance == 40, "deadline released reserve");
        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
        vm.prank(REVIEWER_2);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
        require(escrow.getReport(PROJECT_ID, REPORT_ID).status == BountyLock.ReportStatus.Paid, "late votes did not settle");
    }

    function testWithdrawAvailableCannotTouchReservedFunds() external {
        _fundAndAccept(100, 70);
        escrow.withdrawAvailable(PROJECT_ID, 30);
        require(token.balanceOf(address(this)) == 1_000_000 ether - 70, "withdrawal amount incorrect");

        vm.expectRevert(BountyLock.InsufficientAvailableBalance.selector);
        escrow.withdrawAvailable(PROJECT_ID, 1);
        require(escrow.getProject(PROJECT_ID).reservedBalance == 70, "withdrawal touched reserve");
    }

    function testProjectsKeepBalancesAndReportsIsolated() external {
        bytes32 otherProject = bytes32("project-b");
        escrow.createProject(otherProject, reviewers);
        escrow.depositProjectFunds(PROJECT_ID, 100);
        escrow.depositProjectFunds(otherProject, 25);
        escrow.acceptReportAndReserve(PROJECT_ID, REPORT_ID, RESEARCHER, REPORT_HASH, 40, _futureDeadline());

        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, false);
        vm.prank(REVIEWER_2);
        escrow.castVote(PROJECT_ID, REPORT_ID, false);

        require(escrow.getProject(PROJECT_ID).availableBalance == 100, "first project release incorrect");
        require(escrow.getProject(otherProject).availableBalance == 25, "other project balance changed");
        require(escrow.getProject(otherProject).reservedBalance == 0, "other project reserve changed");
        require(
            escrow.getReport(otherProject, REPORT_ID).status == BountyLock.ReportStatus.None,
            "report leaked between projects"
        );
    }

    function testFuzz_RejectSettlementPreservesFundedAmount(uint128 funded, uint128 requested) external {
        uint256 funding = uint256(funded) % 1e18 + 1;
        uint256 reserve = uint256(requested) % funding + 1;
        bytes32 fuzzProject = bytes32("fuzz-project");
        escrow.createProject(fuzzProject, reviewers);
        escrow.depositProjectFunds(fuzzProject, funding);
        escrow.acceptReportAndReserve(fuzzProject, REPORT_ID, RESEARCHER, REPORT_HASH, reserve, _futureDeadline());
        _voteTwice(fuzzProject, REPORT_ID, false);

        BountyLock.Project memory project = escrow.getProject(fuzzProject);
        require(project.availableBalance + project.reservedBalance == funding, "funding accounting invariant failed");
        require(project.availableBalance == funding && project.reservedBalance == 0, "rejection settlement invariant failed");
    }

    function testReportKeyIsDeterministicAndProjectScoped() external view {
        bytes32 otherProject = bytes32("project-b");
        require(
            escrow.reportKey(PROJECT_ID, REPORT_ID) == escrow.reportKey(PROJECT_ID, REPORT_ID),
            "report key is not deterministic"
        );
        require(
            escrow.reportKey(PROJECT_ID, REPORT_ID) != escrow.reportKey(otherProject, REPORT_ID),
            "report key is not project scoped"
        );
    }

    function _fundAndAccept(uint256 funding, uint256 amount) private {
        escrow.depositProjectFunds(PROJECT_ID, funding);
        escrow.acceptReportAndReserve(PROJECT_ID, REPORT_ID, RESEARCHER, REPORT_HASH, amount, _futureDeadline());
    }

    function _voteTwice(bytes32 projectId, bytes32 reportId, bool approved) private {
        vm.prank(REVIEWER_1);
        escrow.castVote(projectId, reportId, approved);
        vm.prank(REVIEWER_2);
        escrow.castVote(projectId, reportId, approved);
    }

    function _futureDeadline() private view returns (uint64) {
        return uint64(block.timestamp + 1 days);
    }
}
