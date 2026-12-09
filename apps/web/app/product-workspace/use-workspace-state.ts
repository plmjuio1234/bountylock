import { selectAuthentication, selectProject, selectReports, selectReportDetail } from "./selectors";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConnect, useConnection, useConnectors, useDisconnect, usePublicClient, useSendTransaction, useSignMessage, useSwitchChain } from "wagmi";
import { ApiRequestError, apiRequest, readCsrfCookie } from "../../lib/api";
import { useRuntimeConfig } from "../providers";
import { Project, Report, ReportDetail, Attachment, ChainHistory, ReportSort, AuthState, RemoteState, WorkspaceSection, ProjectDraft, ProjectFields, TransactionRecovery, MAX_REVIEWERS, emptyProjectFields, erc20BalanceAbi, errorMessage } from "./shared";

export function useWorkspaceState({ identityRef }: { identityRef: { current: string | null } }) {
const runtime = useRuntimeConfig();

const connection = useConnection();

const connectors = useConnectors();

const { mutateAsync: connectAsync, isPending: connecting } = useConnect();

const { mutateAsync: disconnectAsync, isPending: disconnecting } = useDisconnect();

const { mutateAsync: signMessageAsync, isPending: signing } = useSignMessage();

const { mutateAsync: switchChainAsync, isPending: switchingChain } = useSwitchChain();

const { mutateAsync: sendTransactionAsync, isPending: sendingTransaction } = useSendTransaction();

const publicClient = usePublicClient({ chainId: runtime.chainId });

const address = connection.address;

const chainId = connection.chainId;

const identity = address && chainId !== undefined ? `${address.toLowerCase()}:${chainId}` : null;

const authRequestControllerRef = useRef<AbortController | null>(null);

useLayoutEffect(() => () => authRequestControllerRef.current?.abort(), []);

const [session, setSession] = useState<AuthState | null>(null);

const [sessionRetry, setSessionRetry] = useState(0);

const [authActionError, setAuthActionError] = useState<string | null>(null);

const [projectsRemote, setProjectsRemote] = useState<RemoteState<Project[]> | null>(null);

const [reportsRemote, setReportsRemote] = useState<RemoteState<Report[]> | null>(null);

const [detailRemote, setDetailRemote] = useState<RemoteState<{ report: ReportDetail; attachments: Attachment[] }> | null>(null);

const [historyRemote, setHistoryRemote] = useState<RemoteState<ChainHistory[]> | null>(null);

const [walletBalanceRemote, setWalletBalanceRemote] = useState<RemoteState<string> | null>(null);

const [selectedProjectId, setSelectedProjectId] = useState("");

const [selectedReportId, setSelectedReportId] = useState("");

const [section, setSection] = useState<WorkspaceSection>("inbox");
const [now, setNow] = useState(() => Date.now());
useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

const [projectActionError, setProjectActionError] = useState<string | null>(null);

const [projectActionStatus, setProjectActionStatus] = useState<string | null>(null);

const [projectDraft, setProjectDraft] = useState<ProjectDraft | null>(null);

const [projectFields, setProjectFields] = useState<ProjectFields>(emptyProjectFields);

const [reportProjectId, setReportProjectId] = useState("");

const [reportFields, setReportFields] = useState({ title: "", text: "" });

const reportFileInput = useRef<HTMLInputElement>(null);

const [reportActionError, setReportActionError] = useState<string | null>(null);

const [reportActionStatus, setReportActionStatus] = useState<string | null>(null);

const [submittingReport, setSubmittingReport] = useState(false);

const [pendingReport, setPendingReport] = useState<{ key: string; id: string } | null>(null);

const [recoveryFile, setRecoveryFile] = useState<File | null>(null);

const recoveryFileInput = useRef<HTMLInputElement>(null);

const [reportSearch, setReportSearch] = useState("");

const [reportSort, setReportSort] = useState<ReportSort>("newest");

const [refreshVersion, setRefreshVersion] = useState(0);

const [walletBalanceRefreshVersion, setWalletBalanceRefreshVersion] = useState(0);

const [transactionBusy, setTransactionBusy] = useState(false);

const transactionLock = useRef(false);

const transactionStageRef = useRef<string | null>(null);

const [transactionRecovery, setTransactionRecovery] = useState<TransactionRecovery | null>(null);

const [financeAmount, setFinanceAmount] = useState("");

const [acceptAmount, setAcceptAmount] = useState("");

const [acceptDeadline, setAcceptDeadline] = useState("");

const [transactionError, setTransactionError] = useState<string | null>(null);

const [transactionSteps, setTransactionSteps] = useState<{ id: number; label: string }[]>([]);

const [transactionStatus, setTransactionStatus] = useState<string | null>(null);

const { currentSession, authenticated, connected, walletBalanceKey, walletBalance, authStatus } = selectAuthentication({ runtime, connection, address, chainId, identity, session, walletBalanceRemote, refreshVersion, walletBalanceRefreshVersion });

useEffect(() => {
    const key = identity;
    if (!key || !address || chainId === undefined || chainId !== runtime.chainId) return;
    if (!readCsrfCookie()) {
      queueMicrotask(() => {
        if (identityRef.current === key) setSession({ identity: key, status: "needs-auth" });
      });
      return;
    }

    const controller = new AbortController();
    void apiRequest<{ address: string; chainId: number }>("/api/auth/session", {
      signal: controller.signal,
    })
      .then((savedSession) => {
        if (controller.signal.aborted || identityRef.current !== key) return;
        if (savedSession.address.toLowerCase() !== address.toLowerCase() || savedSession.chainId !== chainId) {
          setSession({ identity: key, status: "needs-auth" });
          return;
        }
        const csrfToken = readCsrfCookie();
        if (!csrfToken) {
          setSession({
            identity: key,
            status: "failed",
            error: "보호된 요청 토큰을 복원하지 못했습니다. 다시 지갑 인증을 진행해 주세요.",
          });
          return;
        }
        setRefreshVersion((version) => version + 1);
        setSession({ identity: key, status: "ready", csrfToken });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || identityRef.current !== key) return;
        if (error instanceof ApiRequestError && error.status === 401) {
          setSession({ identity: key, status: "needs-auth" });
        } else {
          setSession({ identity: key, status: "failed", error: errorMessage(error) });
        }
      });

    return () => controller.abort();
  }, [identity, address, chainId, runtime.chainId, sessionRetry, identityRef]);

useEffect(() => {
    if (!connected || !identity || !address || !publicClient || !walletBalanceKey) return;
    let active = true;
    void publicClient.readContract({
      address: runtime.token.address,
      abi: erc20BalanceAbi,
      functionName: "balanceOf",
      args: [address],
    })
      .then((balance) => {
        if (active && identityRef.current === identity) {
          setWalletBalanceRemote({ key: walletBalanceKey, status: "ready", data: balance.toString() });
        }
      })
      .catch((error: unknown) => {
        if (active && identityRef.current === identity) {
          setWalletBalanceRemote({ key: walletBalanceKey, status: "error", error: errorMessage(error) });
        }
      });
    return () => {
      active = false;
    };
  }, [
    connected,
    identity,
    address,
    publicClient,
    runtime.token.address,
    walletBalanceKey,
    identityRef,
  ]);

useEffect(() => {
    if (!authenticated || !identity) return;
    const key = `${identity}:${refreshVersion}`;
    const controller = new AbortController();
    void apiRequest("/api/sync", {
      method: "POST",
      csrfToken: currentSession?.csrfToken,
      signal: controller.signal,
    })
      .then(() => apiRequest<{ projects: Project[] }>("/api/projects", { signal: controller.signal }))
      .then(({ projects }) => {
        if (!controller.signal.aborted && identityRef.current === identity) {
          setProjectsRemote({ key, status: "ready", data: projects });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || identityRef.current !== identity) return;
        if (error instanceof ApiRequestError && error.status === 401) {
          setSession({ identity, status: "needs-auth" });
          return;
        }
        setProjectsRemote({ key, status: "error", error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [authenticated, identity, refreshVersion, currentSession?.csrfToken, identityRef]);

const { projectsKey, projects, selectedProject, selectedProjectIdForQuery, reportProjectIdCandidate, reportProjectIdForAction, pendingReportKey, pendingReportId, projectReportsKey } = selectProject({ identity, projectsRemote, selectedProjectId, reportProjectId, pendingReport, reportSearch, refreshVersion, authenticated });

useEffect(() => {
    if (!authenticated || !identity || !selectedProjectIdForQuery) return;
    const query = reportSearch.trim();
    const key = `${identity}:${selectedProjectIdForQuery}:${query}:${refreshVersion}`;
    const controller = new AbortController();
    void apiRequest<{ reports: Report[] }>(`/api/projects/${selectedProjectIdForQuery}/reports${query ? `?query=${encodeURIComponent(query)}` : ""}`, {
      signal: controller.signal,
    })
      .then(({ reports }) => {
        if (!controller.signal.aborted && identityRef.current === identity) {
          setReportsRemote({ key, status: "ready", data: reports });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || identityRef.current !== identity) return;
        if (error instanceof ApiRequestError && error.status === 401) {
          setSession({ identity, status: "needs-auth" });
          return;
        }
        setReportsRemote({ key, status: "error", error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [authenticated, identity, selectedProjectIdForQuery, reportSearch, refreshVersion, identityRef]);

const { reports, selectedReport, selectedReportIdForQuery } = selectReports({ reportsRemote, selectedReportId, projectReportsKey });

useEffect(() => {
    if (!authenticated || !identity || !selectedReportIdForQuery) return;
    const key = `${identity}:${selectedReportIdForQuery}:${refreshVersion}`;
    const controller = new AbortController();
    void apiRequest<{ report: ReportDetail; attachments: Attachment[] }>(
      `/api/reports/${selectedReportIdForQuery}`,
      { signal: controller.signal },
    )
      .then((detail) => {
        if (!controller.signal.aborted && identityRef.current === identity) {
          setDetailRemote({ key, status: "ready", data: detail });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || identityRef.current !== identity) return;
        if (error instanceof ApiRequestError && error.status === 401) {
          setSession({ identity, status: "needs-auth" });
          return;
        }
        setDetailRemote({ key, status: "error", error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [authenticated, identity, selectedReportIdForQuery, refreshVersion, identityRef]);

useEffect(() => {
    if (!authenticated || !identity || !selectedReportIdForQuery) return;
    const key = `${identity}:${selectedReportIdForQuery}:${refreshVersion}`;
    const controller = new AbortController();
    void apiRequest<{ history: ChainHistory[] }>(`/api/reports/${selectedReportIdForQuery}/history`, {
      signal: controller.signal,
    })
      .then(({ history }) => {
        if (!controller.signal.aborted && identityRef.current === identity) {
          setHistoryRemote({ key, status: "ready", data: history });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || identityRef.current !== identity) return;
        setHistoryRemote({ key, status: "error", error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [authenticated, identity, selectedReportIdForQuery, refreshVersion, identityRef]);

const { reportDetailKey, reportDetail, reportHistoryKey, reportHistory, hasVotedOnSelectedReport, isOwner, isReviewer, canSeeProjectFinance, projectActionBusy } = selectReportDetail({ address, identity, detailRemote, historyRemote, projectActionStatus, refreshVersion, authenticated, selectedProject, selectedReportIdForQuery });

useEffect(() => {
    if (!authenticated || !identity) return;
    try {
      const raw = window.localStorage.getItem(`bl-transaction-recovery:${identity}`);
      if (!raw) return;
      const saved = JSON.parse(raw) as TransactionRecovery;
      if (
        /^0x[0-9a-f]{64}$/i.test(saved.hash) &&
        /^0x[0-9a-f]{64}$/i.test(saved.projectId) &&
        (saved.kind === "transaction" || saved.kind === "deposit-approval")
      ) queueMicrotask(() => {
        if (identityRef.current === identity) setTransactionRecovery(saved);
      });
    } catch {
      queueMicrotask(() => setTransactionError("저장된 거래 복구 정보를 읽지 못했습니다."));
    }
  }, [authenticated, identity, identityRef]);

useEffect(() => {
    if (!authenticated || !identity || !selectedProjectIdForQuery) return;
    try {
      const key = `bl-report-recovery:${identity}:${selectedProjectIdForQuery}`;
      const reportId = window.localStorage.getItem(key);
      const value = reportId && /^0x[0-9a-f]{64}$/i.test(reportId) ? { key, id: reportId } : null;
      queueMicrotask(() => {
        if (identityRef.current === identity) setPendingReport(value);
      });
    } catch {
      queueMicrotask(() => setReportActionError("저장된 제보 복구 정보를 읽지 못했습니다."));
    }
  }, [authenticated, identity, selectedProjectIdForQuery, identityRef]);

useEffect(() => {
    if (!identity || !authenticated) return;
    try {
      const raw = window.localStorage.getItem(`bl-project-recovery:${identity}`);
      if (!raw) return;
      const draft = JSON.parse(raw) as ProjectDraft;
      if (
        /^0x[0-9a-f]{64}$/i.test(draft.projectId) &&
        /^0x[0-9a-f]{64}$/i.test(draft.txHash) &&
        Array.isArray(draft.reviewers) && draft.reviewers.length >= 1 && draft.reviewers.length <= MAX_REVIEWERS &&
        Number.isInteger(draft.threshold) && draft.threshold >= 1 && draft.threshold <= draft.reviewers.length &&
        typeof draft.category === "string" && typeof draft.isPublic === "boolean" &&
        typeof draft.title === "string" && typeof draft.description === "string"
      ) queueMicrotask(() => {
        if (identityRef.current === identity) setProjectDraft(draft);
      });
    } catch {
      queueMicrotask(() => setProjectActionError("프로젝트 거래 복구 정보를 읽지 못했습니다."));
    }
  }, [authenticated, identity, identityRef]);

const projectOptions = useMemo(
    () => projects.map((project) => ({ value: project.id, label: project.title })),
    [projects],
  );

const sortedReports = useMemo(
    () => [...reports].sort((left, right) => {
      const dateOrder = left.submittedAt.localeCompare(right.submittedAt);
      if (dateOrder !== 0) return reportSort === "newest" ? -dateOrder : dateOrder;
      return left.id.localeCompare(right.id);
    }),
    [reports, reportSort],
  );

const title = section === "inbox"
    ? "제보함"
    : section === "settings"
      ? "프로젝트 설정"
      : section === "board"
        ? "공개 보드"
        : "보상 및 자금";
return { now, runtime, connection, connectors, connectAsync, connecting, disconnectAsync, disconnecting, signMessageAsync, signing, switchChainAsync, switchingChain, sendTransactionAsync, sendingTransaction, publicClient, address, chainId, identity, authRequestControllerRef, session, setSession, sessionRetry, setSessionRetry, authActionError, setAuthActionError, projectsRemote, setProjectsRemote, reportsRemote, setReportsRemote, detailRemote, setDetailRemote, historyRemote, setHistoryRemote, walletBalanceRemote, setWalletBalanceRemote, selectedProjectId, setSelectedProjectId, selectedReportId, setSelectedReportId, section, setSection, projectActionError, setProjectActionError, projectActionStatus, setProjectActionStatus, projectDraft, setProjectDraft, projectFields, setProjectFields, reportProjectId, setReportProjectId, reportFields, setReportFields, reportFileInput, reportActionError, setReportActionError, reportActionStatus, setReportActionStatus, submittingReport, setSubmittingReport, pendingReport, setPendingReport, recoveryFile, setRecoveryFile, recoveryFileInput, reportSearch, setReportSearch, reportSort, setReportSort, refreshVersion, setRefreshVersion, walletBalanceRefreshVersion, setWalletBalanceRefreshVersion, transactionBusy, setTransactionBusy, transactionLock, transactionStageRef, transactionRecovery, setTransactionRecovery, financeAmount, setFinanceAmount, acceptAmount, setAcceptAmount, acceptDeadline, setAcceptDeadline, transactionError, setTransactionError, transactionSteps, setTransactionSteps, transactionStatus, setTransactionStatus, currentSession, authenticated, connected, walletBalanceKey, walletBalance, authStatus, projectsKey, projects, selectedProject, selectedProjectIdForQuery, reportProjectIdCandidate, reportProjectIdForAction, pendingReportKey, pendingReportId, projectReportsKey, reports, selectedReport, selectedReportIdForQuery, reportDetailKey, reportDetail, reportHistoryKey, reportHistory, hasVotedOnSelectedReport, isOwner, isReviewer, canSeeProjectFinance, projectActionBusy, projectOptions, sortedReports, title, identityRef };
}
export type WorkspaceState = ReturnType<typeof useWorkspaceState>;
