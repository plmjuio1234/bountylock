import { keccak256, toBytes, toHex } from "viem";
import { apiRequest } from "../../lib/api";
import { MAX_REVIEWERS, Project, ProjectDraft, emptyProjectFields, shortAddress, errorMessage } from "./shared";

import type { WorkspaceState } from "./use-workspace-state";
import type { TransactionsActions } from "./transactions-actions";
export function createProjectsActions({ runtime, sendTransactionAsync, publicClient, address, chainId, identity, setProjectActionError, setProjectActionStatus, projectDraft, setProjectDraft, projectFields, setProjectFields, setRefreshVersion, transactionStageRef, setTransactionError, setTransactionSteps, currentSession, selectedProject, identityRef, recordTransactionStage, recordTransactionFailure }: Pick<WorkspaceState, "runtime" | "sendTransactionAsync" | "publicClient" | "address" | "chainId" | "identity" | "setProjectActionError" | "setProjectActionStatus" | "projectDraft" | "setProjectDraft" | "projectFields" | "setProjectFields" | "setRefreshVersion" | "transactionStageRef" | "setTransactionError" | "setTransactionSteps" | "currentSession" | "selectedProject" | "identityRef"> & Pick<TransactionsActions, "recordTransactionStage" | "recordTransactionFailure">) {
function rememberProjectDraft(draft: ProjectDraft) {
    if (!identity) return;
    try {
      window.localStorage.setItem(`bl-project-recovery:${identity}`, JSON.stringify(draft));
      setProjectDraft(draft);
    } catch {
      setProjectActionError("브라우저에 거래 복구 정보를 저장하지 못했습니다. 이 화면을 닫지 말고 확인을 마쳐 주세요.");
    }
  }

async function registerCreatedProject(draft: ProjectDraft) {
    if (!currentSession?.csrfToken || !publicClient || !identity) return;
    setProjectActionStatus("프로젝트 생성 영수증 확인 중");
    recordTransactionStage(`프로젝트 생성 영수증 확인 중 · ${shortAddress(draft.txHash)}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: draft.txHash });
    if (receipt.status !== "success") {
      window.localStorage.removeItem(`bl-project-recovery:${identity}`);
      setProjectDraft(null);
      throw new Error("프로젝트 생성 거래가 체인에서 되돌려졌습니다. 새 거래를 만들 수 있습니다.");
    }
    if (identityRef.current !== identity) throw new Error("지갑 계정이나 네트워크가 바뀌어 프로젝트 등록을 중단했습니다.");
    recordTransactionStage(`프로젝트 생성 영수증 mined · ${shortAddress(draft.txHash)}`);
    setProjectActionStatus("프로젝트 생성 영수증 mined · 서버 등록 중");
    const registration = apiRequest("/api/projects", {
      method: "POST",
      csrfToken: currentSession.csrfToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: draft.projectId,
        txHash: draft.txHash,
        reviewers: draft.reviewers,
        threshold: draft.threshold,
        category: draft.category,
        isPublic: draft.isPublic,
        title: draft.title,
        description: draft.description,
        conditions: draft.conditions,
      }),
    });
    recordTransactionStage("서버 프로젝트 등록 HTTP 요청 전송");
    await registration;
    window.localStorage.removeItem(`bl-project-recovery:${identity}`);
    setProjectDraft(null);
    setProjectActionStatus("프로젝트 생성과 서버 등록을 확인했습니다.");
    recordTransactionStage("프로젝트 생성 및 서버 등록 완료");
    setProjectFields(emptyProjectFields);
    setRefreshVersion((version) => version + 1);
  }

async function createProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!currentSession?.csrfToken || !address || !identity || chainId !== runtime.chainId || !publicClient) return;
    setProjectActionError(null);
    setProjectActionStatus(null);
    const reviewers = projectFields.reviewers.map(({ address }) => address.trim()) as ProjectDraft["reviewers"];
    const { threshold } = projectFields;
    if (!projectFields.title.trim() || reviewers.length < 1 || reviewers.length > MAX_REVIEWERS ||
        reviewers.some((value) => !/^0x[0-9a-fA-F]{40}$/.test(value)) ||
        new Set(reviewers.map((value) => value.toLowerCase())).size !== reviewers.length ||
        reviewers.some((value) => /^0x0{40}$/i.test(value))) {
      setProjectActionError(`프로젝트 이름과 서로 다른 검토자 지갑 주소를 1~${MAX_REVIEWERS}개 입력해 주세요.`);
      return;
    }
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > reviewers.length) {
      setProjectActionError("승인 기준은 1명부터 검토자 수까지 정할 수 있습니다.");
      return;
    }
    let conditions: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(projectFields.conditions);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("조건은 JSON 객체여야 합니다.");
      conditions = parsed as Record<string, unknown>;
    } catch (error) {
      setProjectActionError(errorMessage(error));
      return;
    }
    const draft: Omit<ProjectDraft, "txHash"> = {
      projectId: keccak256(toHex(toBytes(crypto.randomUUID()))),
      reviewers,
      threshold,
      category: projectFields.category,
      isPublic: projectFields.isPublic,
      title: projectFields.title.trim(),
      description: projectFields.description,
      conditions,
    };
    try {
      setProjectActionStatus("지갑에서 프로젝트 생성 요청 준비 중");
      setTransactionError(null);
      setTransactionSteps([]);
      transactionStageRef.current = null;
      recordTransactionStage("서버가 프로젝트와 생성 거래를 확인하는 중");
      const prepared = await apiRequest<{ transaction: { to: `0x${string}`; data: `0x${string}`; value: `0x${string}`; chainId: number } }>("/api/projects/prepare", {
        method: "POST",
        csrfToken: currentSession.csrfToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: draft.projectId, reviewers, threshold }),
      });
      if (identityRef.current !== identity) throw new Error("지갑 계정이나 네트워크가 바뀌어 프로젝트 생성을 중단했습니다.");
      setProjectActionStatus("지갑에서 프로젝트 생성 서명을 요청했습니다.");
      recordTransactionStage("지갑 서명 요청 · 프로젝트 생성");
      const txHash = await sendTransactionAsync({ ...prepared.transaction, value: BigInt(prepared.transaction.value) });
      const recovery: ProjectDraft = { ...draft, txHash };
      rememberProjectDraft(recovery);
      setProjectActionStatus(`프로젝트 생성 거래 전파됨 · ${shortAddress(txHash)}`);
      recordTransactionStage(`프로젝트 생성 해시 수신 · 전파됨 ${shortAddress(txHash)}`);
      await registerCreatedProject(recovery);
    } catch (error) {
      setProjectActionError(errorMessage(error));
      setProjectActionStatus(null);
      recordTransactionFailure(error, false);
    }
  }

async function recoverProjectCreation() {
    if (!projectDraft) return;
    setProjectActionError(null);
    setTransactionError(null);
    transactionStageRef.current = null;
    try {
      await registerCreatedProject(projectDraft);
    } catch (error) {
      setProjectActionError(errorMessage(error));
      setProjectActionStatus(null);
      recordTransactionFailure(error, false);
    }
  }

async function saveProjectMetadata(values: Pick<Project, "title" | "description" | "conditions" | "category" | "isPublic">) {
    if (!selectedProject || !currentSession?.csrfToken) return;
    setProjectActionError(null);
    setProjectActionStatus("프로젝트 정보 저장 중");
    try {
      await apiRequest(`/api/projects/${selectedProject.id}`, {
        method: "PATCH",
        csrfToken: currentSession.csrfToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      setProjectActionStatus("프로젝트 정보를 저장했습니다.");
      setRefreshVersion((version) => version + 1);
    } catch (error) {
      setProjectActionError(errorMessage(error));
      setProjectActionStatus(null);
    }
  }
return { rememberProjectDraft, registerCreatedProject, createProject, recoverProjectCreation, saveProjectMetadata };
}
export type ProjectsActions = ReturnType<typeof createProjectsActions>;
