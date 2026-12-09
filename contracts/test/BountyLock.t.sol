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
    address[] private reviewers;

    function setUp() public {
        reviewers = [REVIEWER_1, REVIEWER_2, REVIEWER_3];
        token = new LocalRewardToken(address(this), 1_000_000 ether);
        escrow = new BountyLock(token);
        token.approve(address(escrow), type(uint256).max);
        escrow.createProject(PROJECT_ID, reviewers, 2);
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
        feeEscrow.createProject(PROJECT_ID, reviewers, 2);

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
        escrow.createProject(bytes32(0), reviewers, 2);

        address[] memory zeroReviewer = new address[](3);
        (zeroReviewer[0], zeroReviewer[1], zeroReviewer[2]) = (REVIEWER_1, address(0), REVIEWER_3);
        vm.expectRevert(BountyLock.InvalidReviewer.selector);
        escrow.createProject(bytes32("zero-reviewer"), zeroReviewer, 2);

        address[] memory duplicateReviewer = new address[](3);
        (duplicateReviewer[0], duplicateReviewer[1], duplicateReviewer[2]) = (REVIEWER_1, REVIEWER_1, REVIEWER_3);
        vm.expectRevert(BountyLock.DuplicateReviewer.selector);
        escrow.createProject(bytes32("duplicate-reviewer"), duplicateReviewer, 2);

        vm.expectRevert(BountyLock.ProjectAlreadyExists.selector);
        escrow.createProject(PROJECT_ID, reviewers, 2);

        vm.expectRevert(BountyLock.InvalidReviewerCount.selector);
        escrow.createProject(bytes32("no-reviewers"), new address[](0), 1);

        vm.expectRevert(BountyLock.InvalidReviewerCount.selector);
        escrow.createProject(bytes32("too-many"), _reviewers(8), 5);

        vm.expectRevert(BountyLock.InvalidThreshold.selector);
        escrow.createProject(bytes32("zero-threshold"), reviewers, 0);

        vm.expectRevert(BountyLock.InvalidThreshold.selector);
        escrow.createProject(bytes32("high-threshold"), reviewers, 4);
    }

    function testSingleReviewerProjectSettlesOnOneVote() external {
        bytes32 solo = bytes32("solo");
        address[] memory one = new address[](1);
        one[0] = REVIEWER_1;
        escrow.createProject(solo, one, 1);
        escrow.depositProjectFunds(solo, 50);
        escrow.acceptReportAndReserve(solo, REPORT_ID, RESEARCHER, REPORT_HASH, 50, _futureDeadline());

        vm.prank(REVIEWER_1);
        escrow.castVote(solo, REPORT_ID, true);
        require(escrow.getReport(solo, REPORT_ID).status == BountyLock.ReportStatus.Paid, "single approval did not pay");
        require(token.balanceOf(RESEARCHER) == 50, "researcher not paid");
    }

    function testThreeOfFiveSettlesByConfiguredThreshold() external {
        bytes32 panel = bytes32("panel");
        address[] memory five = _reviewers(5);
        escrow.createProject(panel, five, 3);
        escrow.depositProjectFunds(panel, 100);
        escrow.acceptReportAndReserve(panel, REPORT_ID, RESEARCHER, REPORT_HASH, 30, _futureDeadline());

        vm.prank(five[0]);
        escrow.castVote(panel, REPORT_ID, true);
        vm.prank(five[1]);
        escrow.castVote(panel, REPORT_ID, true);
        vm.prank(five[2]);
        escrow.castVote(panel, REPORT_ID, false);
        require(escrow.getReport(panel, REPORT_ID).status == BountyLock.ReportStatus.Pending, "settled before threshold");

        vm.prank(five[3]);
        escrow.castVote(panel, REPORT_ID, true);
        require(escrow.getReport(panel, REPORT_ID).status == BountyLock.ReportStatus.Paid, "threshold approval did not pay");
        require(escrow.getProject(panel).threshold == 3, "threshold not stored");
    }

    function testThreeOfFiveRejectsOnceApprovalIsImpossible() external {
        bytes32 panel = bytes32("panel-reject");
        address[] memory five = _reviewers(5);
        escrow.createProject(panel, five, 3);
        escrow.depositProjectFunds(panel, 100);
        escrow.acceptReportAndReserve(panel, REPORT_ID, RESEARCHER, REPORT_HASH, 30, _futureDeadline());

        vm.prank(five[0]);
        escrow.castVote(panel, REPORT_ID, false);
        vm.prank(five[1]);
        escrow.castVote(panel, REPORT_ID, false);
        require(escrow.getReport(panel, REPORT_ID).status == BountyLock.ReportStatus.Pending, "rejected while approval possible");

        vm.prank(five[2]);
        escrow.castVote(panel, REPORT_ID, false);
        BountyLock.Project memory project = escrow.getProject(panel);
        require(escrow.getReport(panel, REPORT_ID).status == BountyLock.ReportStatus.Rejected, "impossible approval not rejected");
        require(project.availableBalance == 100 && project.reservedBalance == 0, "reserve not released");
    }

    function testExpireReportReleasesReserveOnlyAfterDeadline() external {
        _fundAndAccept(100, 40);
        vm.expectRevert(BountyLock.DeadlineNotReached.selector);
        escrow.expireReport(PROJECT_ID, REPORT_ID);

        vm.prank(REVIEWER_1);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
        vm.warp(uint256(escrow.getReport(PROJECT_ID, REPORT_ID).deadline) + 1);
        vm.prank(address(0xBAD));
        escrow.expireReport(PROJECT_ID, REPORT_ID);

        BountyLock.Project memory project = escrow.getProject(PROJECT_ID);
        require(escrow.getReport(PROJECT_ID, REPORT_ID).status == BountyLock.ReportStatus.Expired, "report not expired");
        require(project.availableBalance == 100 && project.reservedBalance == 0, "expiry did not release reserve");
        require(token.balanceOf(RESEARCHER) == 0, "expiry paid researcher");

        vm.expectRevert(BountyLock.ReportNotPending.selector);
        vm.prank(REVIEWER_2);
        escrow.castVote(PROJECT_ID, REPORT_ID, true);
        vm.expectRevert(BountyLock.ReportNotPending.selector);
        escrow.expireReport(PROJECT_ID, REPORT_ID);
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
        escrow.createProject(otherProject, reviewers, 2);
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
        escrow.createProject(fuzzProject, reviewers, 2);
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

    function _reviewers(uint256 count) private pure returns (address[] memory list) {
        list = new address[](count);
        for (uint256 i; i < count; ++i) list[i] = address(uint160(0x1000 + i));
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
