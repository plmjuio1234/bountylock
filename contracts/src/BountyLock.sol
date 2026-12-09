// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "../lib/openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";

contract BountyLock {
    using SafeERC20 for IERC20;

    enum ReportStatus {
        None,
        Pending,
        Paid,
        Rejected,
        Expired
    }

    enum Vote {
        None,
        Approve,
        Reject
    }

    struct Project {
        address owner;
        address[] reviewers;
        uint8 threshold;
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

    error ZeroAddress();
    error InvalidProjectId();
    error InvalidReportId();
    error InvalidReportHash();
    error InvalidReviewer();
    error DuplicateReviewer();
    error InvalidReviewerCount();
    error InvalidThreshold();
    error DeadlineNotReached();
    error ProjectAlreadyExists();
    error ProjectNotFound();
    error ReportAlreadyExists();
    error ReportNotFound();
    error ReportNotPending();
    error NotProjectOwner();
    error NotReviewer();
    error AlreadyVoted();
    error InvalidAmount();
    error InvalidDeadline();
    error InsufficientAvailableBalance();
    error UnsupportedTokenBehavior();
    error ReentrantCall();

    event ProjectCreated(bytes32 indexed projectId, address indexed owner, address[] reviewers, uint8 threshold);
    event ProjectFundsDeposited(bytes32 indexed projectId, address indexed from, uint256 amount, uint256 availableBalance);
    event FundsWithdrawn(bytes32 indexed projectId, address indexed owner, uint256 amount, uint256 availableBalance);
    event ReportAccepted(
        bytes32 indexed projectId,
        bytes32 indexed reportId,
        address indexed researcher,
        bytes32 reportHash,
        uint256 amount,
        uint64 deadline
    );
    event VoteCast(
        bytes32 indexed projectId,
        bytes32 indexed reportId,
        address indexed reviewer,
        bool approved,
        uint8 approvalCount,
        uint8 rejectionCount
    );
    event ReportSettled(
        bytes32 indexed projectId,
        bytes32 indexed reportId,
        ReportStatus status,
        address researcher,
        uint256 amount
    );

    uint256 public constant MAX_REVIEWERS = 7;

    IERC20 public immutable rewardToken;

    mapping(bytes32 projectId => Project project) private _projects;
    mapping(bytes32 key => Report report) private _reports;
    mapping(bytes32 key => mapping(address reviewer => Vote vote)) private _votes;

    uint256 private _entered = 1;

    constructor(IERC20 rewardToken_) {
        if (address(rewardToken_) == address(0)) revert ZeroAddress();
        rewardToken = rewardToken_;
    }

    modifier nonReentrant() {
        if (_entered != 1) revert ReentrantCall();
        _entered = 2;
        _;
        _entered = 1;
    }

    function createProject(bytes32 projectId, address[] calldata reviewers, uint8 threshold) external {
        if (projectId == bytes32(0)) revert InvalidProjectId();
        if (_projects[projectId].exists) revert ProjectAlreadyExists();
        if (reviewers.length == 0 || reviewers.length > MAX_REVIEWERS) revert InvalidReviewerCount();
        if (threshold == 0 || threshold > reviewers.length) revert InvalidThreshold();
        bool hasZeroAddress = false;
        bool hasDuplicate = false;
        for (uint256 i; i < reviewers.length; ++i) {
            address reviewer = reviewers[i];
            if (reviewer == address(0)) hasZeroAddress = true;
            for (uint256 j; j < i; ++j) {
                if (reviewers[j] == reviewer) hasDuplicate = true;
            }
        }
        if (hasZeroAddress) revert InvalidReviewer();
        if (hasDuplicate) revert DuplicateReviewer();

        Project storage project = _projects[projectId];
        project.owner = msg.sender;
        project.reviewers = reviewers;
        project.threshold = threshold;
        project.exists = true;
        emit ProjectCreated(projectId, msg.sender, reviewers, threshold);
    }

    function depositProjectFunds(bytes32 projectId, uint256 amount) external nonReentrant {
        Project storage project = _getProject(projectId);
        if (msg.sender != project.owner) revert NotProjectOwner();
        if (amount == 0) revert InvalidAmount();

        uint256 balanceBefore = rewardToken.balanceOf(address(this));
        rewardToken.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = rewardToken.balanceOf(address(this)) - balanceBefore;
        if (received < amount || received > amount) revert UnsupportedTokenBehavior();

        project.availableBalance += amount;
        emit ProjectFundsDeposited(projectId, msg.sender, amount, project.availableBalance);
    }

    function acceptReportAndReserve(
        bytes32 projectId,
        bytes32 reportId,
        address researcher,
        bytes32 reportHash,
        uint256 amount,
        uint64 deadline
    ) external {
        Project storage project = _getProject(projectId);
        if (msg.sender != project.owner) revert NotProjectOwner();
        if (reportId == bytes32(0)) revert InvalidReportId();
        if (researcher == address(0)) revert ZeroAddress();
        if (reportHash == bytes32(0)) revert InvalidReportHash();
        if (amount == 0) revert InvalidAmount();
        uint256 currentTime = block.timestamp;
        if (deadline <= currentTime) revert InvalidDeadline();
        if (project.availableBalance < amount) revert InsufficientAvailableBalance();

        bytes32 key = reportKey(projectId, reportId);
        if (_reports[key].exists) revert ReportAlreadyExists();

        project.availableBalance -= amount;
        project.reservedBalance += amount;
        _reports[key] = Report({
            researcher: researcher,
            reportHash: reportHash,
            amount: amount,
            deadline: deadline,
            approvals: 0,
            rejections: 0,
            status: ReportStatus.Pending,
            exists: true
        });
        emit ReportAccepted(projectId, reportId, researcher, reportHash, amount, deadline);
    }

    function castVote(bytes32 projectId, bytes32 reportId, bool approved) external nonReentrant {
        Project storage project = _getProject(projectId);
        bytes32 key = reportKey(projectId, reportId);
        Report storage report = _getReport(key);
        if (report.status != ReportStatus.Pending) revert ReportNotPending();

        bool isReviewer = false;
        for (uint256 i; i < project.reviewers.length; ++i) {
            if (project.reviewers[i] == msg.sender) {
                isReviewer = true;
                break;
            }
        }
        if (!isReviewer) revert NotReviewer();
        if (_votes[key][msg.sender] != Vote.None) revert AlreadyVoted();

        if (approved) {
            _votes[key][msg.sender] = Vote.Approve;
            ++report.approvals;
        } else {
            _votes[key][msg.sender] = Vote.Reject;
            ++report.rejections;
        }
        emit VoteCast(projectId, reportId, msg.sender, approved, report.approvals, report.rejections);

        if (report.approvals == project.threshold) {
            report.status = ReportStatus.Paid;
            project.reservedBalance -= report.amount;
            rewardToken.safeTransfer(report.researcher, report.amount);
            emit ReportSettled(projectId, reportId, ReportStatus.Paid, report.researcher, report.amount);
        } else if (report.rejections > project.reviewers.length - project.threshold) {
            report.status = ReportStatus.Rejected;
            project.reservedBalance -= report.amount;
            project.availableBalance += report.amount;
            emit ReportSettled(projectId, reportId, ReportStatus.Rejected, report.researcher, report.amount);
        }
    }

    /// @notice After the deadline, anyone may close an undecided report; its reserve returns to the project.
    function expireReport(bytes32 projectId, bytes32 reportId) external nonReentrant {
        Project storage project = _getProject(projectId);
        Report storage report = _getReport(reportKey(projectId, reportId));
        if (report.status != ReportStatus.Pending) revert ReportNotPending();
        if (block.timestamp <= report.deadline) revert DeadlineNotReached();

        report.status = ReportStatus.Expired;
        project.reservedBalance -= report.amount;
        project.availableBalance += report.amount;
        emit ReportSettled(projectId, reportId, ReportStatus.Expired, report.researcher, report.amount);
    }

    function withdrawAvailable(bytes32 projectId, uint256 amount) external nonReentrant {
        Project storage project = _getProject(projectId);
        if (msg.sender != project.owner) revert NotProjectOwner();
        if (amount == 0) revert InvalidAmount();
        if (project.availableBalance < amount) revert InsufficientAvailableBalance();

        project.availableBalance -= amount;
        rewardToken.safeTransfer(msg.sender, amount);
        emit FundsWithdrawn(projectId, msg.sender, amount, project.availableBalance);
    }

    function getProject(bytes32 projectId) external view returns (Project memory) {
        return _getProject(projectId);
    }

    function getReport(bytes32 projectId, bytes32 reportId) external view returns (Report memory) {
        return _reports[reportKey(projectId, reportId)];
    }

    function getVote(bytes32 projectId, bytes32 reportId, address reviewer) external view returns (Vote) {
        return _votes[reportKey(projectId, reportId)][reviewer];
    }

    function reportKey(bytes32 projectId, bytes32 reportId) public pure returns (bytes32) {
        return keccak256(abi.encode(projectId, reportId));
    }

    function _getProject(bytes32 projectId) private view returns (Project storage project) {
        project = _projects[projectId];
        if (!project.exists) revert ProjectNotFound();
    }

    function _getReport(bytes32 key) private view returns (Report storage report) {
        report = _reports[key];
        if (!report.exists) revert ReportNotFound();
    }
}
