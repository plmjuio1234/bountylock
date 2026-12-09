import { useConnection } from "wagmi";
import { useRuntimeConfig } from "../providers";
import { Project, Report, ReportDetail, Attachment, ChainHistory, AuthState, RemoteState, EMPTY_PROJECTS, EMPTY_REPORTS } from "./shared";

export function selectAuthentication({ runtime, connection, address, chainId, identity, session, walletBalanceRemote, refreshVersion, walletBalanceRefreshVersion }: {
  runtime: ReturnType<typeof useRuntimeConfig>;
  connection: ReturnType<typeof useConnection>;
  address: `0x${string}` | undefined;
  chainId: number | undefined;
  identity: string | null;
  session: AuthState | null;
  walletBalanceRemote: RemoteState<string> | null;
  refreshVersion: number;
  walletBalanceRefreshVersion: number;
}) {
const currentSession = session?.identity === identity ? session : null;

const authenticated = currentSession?.status === "ready";

const connected = connection.status === "connected" && Boolean(address);

const walletBalanceKey = identity && address
    ? `${identity}:${runtime.token.address.toLowerCase()}:${runtime.token.decimals}:${refreshVersion}:${walletBalanceRefreshVersion}`
    : null;

const walletBalance = walletBalanceKey
    ? walletBalanceRemote?.key === walletBalanceKey
      ? walletBalanceRemote
      : { key: walletBalanceKey, status: "loading" as const }
    : null;

const authStatus = !connected
    ? "disconnected"
    : chainId !== runtime.chainId
      ? "wrong-chain"
      : currentSession?.status ?? "restoring";
return { currentSession, authenticated, connected, walletBalanceKey, walletBalance, authStatus };
}

export function selectProject({ identity, projectsRemote, selectedProjectId, reportProjectId, pendingReport, reportSearch, refreshVersion, authenticated }: {
  identity: string | null;
  projectsRemote: RemoteState<Project[]> | null;
  selectedProjectId: string;
  reportProjectId: string;
  pendingReport: { key: string; id: string } | null;
  reportSearch: string;
  refreshVersion: number;
  authenticated: boolean;
}) {
const projectsKey = identity && authenticated ? `${identity}:${refreshVersion}` : null;

const projects =
    projectsKey && projectsRemote?.key === projectsKey && projectsRemote.status === "ready"
      ? projectsRemote.data
      : EMPTY_PROJECTS;

const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? projects[0] ?? null;

const selectedProjectIdForQuery = selectedProject?.id ?? null;

const reportProjectIdCandidate = reportProjectId.trim() || selectedProject?.id || "";

const reportProjectIdForAction =
    /^0x[0-9a-f]{64}$/i.test(reportProjectIdCandidate) && !/^0x0{64}$/i.test(reportProjectIdCandidate)
      ? reportProjectIdCandidate.toLowerCase()
      : null;

const pendingReportKey = identity && reportProjectIdForAction
    ? `bl-report-recovery:${identity}:${reportProjectIdForAction}`
    : null;

const pendingReportId = pendingReport?.key === pendingReportKey ? pendingReport.id : null;

const projectReportsKey = identity && selectedProjectIdForQuery
    ? `${identity}:${selectedProjectIdForQuery}:${reportSearch.trim()}:${refreshVersion}`
    : null;
return { projectsKey, projects, selectedProject, selectedProjectIdForQuery, reportProjectIdCandidate, reportProjectIdForAction, pendingReportKey, pendingReportId, projectReportsKey };
}

export function selectReports({ reportsRemote, selectedReportId, projectReportsKey }: {
  reportsRemote: RemoteState<Report[]> | null;
  selectedReportId: string;
  projectReportsKey: string | null;
}) {
const reports =
    projectReportsKey && reportsRemote?.key === projectReportsKey && reportsRemote.status === "ready"
      ? reportsRemote.data
      : EMPTY_REPORTS;

const selectedReport = reports.find((report) => report.id === selectedReportId) ?? reports[0] ?? null;

const selectedReportIdForQuery = selectedReport?.id ?? null;
return { reports, selectedReport, selectedReportIdForQuery };
}

export function selectReportDetail({ address, identity, detailRemote, historyRemote, projectActionStatus, refreshVersion, authenticated, selectedProject, selectedReportIdForQuery }: {
  address: `0x${string}` | undefined;
  identity: string | null;
  detailRemote: RemoteState<{ report: ReportDetail; attachments: Attachment[] }> | null;
  historyRemote: RemoteState<ChainHistory[]> | null;
  projectActionStatus: string | null;
  refreshVersion: number;
  authenticated: boolean;
  selectedProject: Project | null;
  selectedReportIdForQuery: string | null;
}) {
const reportDetailKey = identity && selectedReportIdForQuery
    ? `${identity}:${selectedReportIdForQuery}:${refreshVersion}`
    : null;

const reportDetail =
    authenticated && detailRemote?.key === reportDetailKey && detailRemote.status === "ready"
      ? detailRemote.data
      : null;

const reportHistoryKey = identity && selectedReportIdForQuery
    ? `${identity}:${selectedReportIdForQuery}:${refreshVersion}`
    : null;

const reportHistory =
    authenticated && historyRemote?.key === reportHistoryKey && historyRemote.status === "ready"
      ? historyRemote.data
      : [];

const hasVotedOnSelectedReport = Boolean(address && reportHistory.some((event) =>
    event.projectionStatus === "applied" &&
    event.event === "VoteCast" &&
    event.reviewer?.toLowerCase() === address.toLowerCase(),
  ));

const isOwner = Boolean(
    selectedProject && address && selectedProject.owner.toLowerCase() === address.toLowerCase(),
  );

const isReviewer = Boolean(
    selectedProject && address && selectedProject.reviewers.some((reviewer) => reviewer.toLowerCase() === address.toLowerCase()),
  );

const canSeeProjectFinance = isOwner || isReviewer;

const projectActionBusy = Boolean(
    projectActionStatus &&
      projectActionStatus !== "프로젝트 생성과 서버 등록을 확인했습니다." &&
      projectActionStatus !== "프로젝트 정보를 저장했습니다.",
  );
return { reportDetailKey, reportDetail, reportHistoryKey, reportHistory, hasVotedOnSelectedReport, isOwner, isReviewer, canSeeProjectFinance, projectActionBusy };
}
