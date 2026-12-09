import { parseUnits } from "viem";
import { apiRequest } from "../../lib/api";
import { Report, TransactionRecovery, shortAddress, errorMessage } from "./shared";

import type { WorkspaceState } from "./use-workspace-state";
export function createTransactionsActions({ runtime, sendTransactionAsync, publicClient, identity, setRefreshVersion, setTransactionBusy, transactionLock, transactionStageRef, transactionRecovery, setTransactionRecovery, financeAmount, acceptAmount, acceptDeadline, setTransactionError, setTransactionSteps, setTransactionStatus, currentSession, selectedProject, identityRef }: Pick<WorkspaceState, "runtime" | "sendTransactionAsync" | "publicClient" | "identity" | "setRefreshVersion" | "setTransactionBusy" | "transactionLock" | "transactionStageRef" | "transactionRecovery" | "setTransactionRecovery" | "financeAmount" | "acceptAmount" | "acceptDeadline" | "setTransactionError" | "setTransactionSteps" | "setTransactionStatus" | "currentSession" | "selectedProject" | "identityRef"> ) {
function saveTransactionRecovery(recovery: TransactionRecovery) {
    if (!identity) return;
    window.localStorage.setItem(`bl-transaction-recovery:${identity}`, JSON.stringify(recovery));
    setTransactionRecovery(recovery);
  }

function recordTransactionStage(stage: string) {
    transactionStageRef.current = stage;
    setTransactionStatus(stage);
    setTransactionSteps((steps) => [...steps, { id: (steps.at(-1)?.id ?? -1) + 1, label: stage }]);
  }

function recordTransactionFailure(error: unknown, showTransactionError = true) {
    const failedStage = transactionStageRef.current;
    if (failedStage) setTransactionSteps((steps) => [...steps, { id: (steps.at(-1)?.id ?? -1) + 1, label: `오류 · ${failedStage}` }]);
    transactionStageRef.current = null;
    setTransactionStatus(null);
    if (showTransactionError) setTransactionError(errorMessage(error));
  }

async function confirmAndSync(hash: `0x${string}`) {
    if (!publicClient || !identity) throw new Error("현재 네트워크의 읽기 전용 RPC를 확인할 수 없습니다.");
    recordTransactionStage(`체인 영수증 확인 중 · ${shortAddress(hash)}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      window.localStorage.removeItem(`bl-transaction-recovery:${identity}`);
      setTransactionRecovery(null);
      throw new Error("체인 거래가 되돌려졌습니다. 새 상태를 다시 불러왔습니다.");
    }
    if (identityRef.current !== identity) throw new Error("지갑 계정이나 네트워크가 바뀌어 후속 동기화를 중단했습니다.");
    recordTransactionStage(`체인 영수증 mined · ${shortAddress(hash)}`);
    const syncRequest = apiRequest("/api/sync", { method: "POST", csrfToken: currentSession?.csrfToken });
    recordTransactionStage("서버 프로젝션 동기화 중 · HTTP 요청 전송");
    await syncRequest;
    window.localStorage.removeItem(`bl-transaction-recovery:${identity}`);
    setTransactionRecovery(null);
    recordTransactionStage("서버 프로젝션 동기화 완료");
    setRefreshVersion((version) => version + 1);
  }

async function sendPreparedTransaction(
    transaction: { to: `0x${string}`; data: `0x${string}`; value: `0x${string}`; chainId: number },
    projectId: string,
    kind: TransactionRecovery["kind"] = "transaction",
    amount?: string,
  ) {
    if (!identity) throw new Error("지갑 세션을 확인할 수 없습니다.");
    recordTransactionStage("지갑 서명 요청 · 거래");
    const hash = await sendTransactionAsync({ ...transaction, value: BigInt(transaction.value) });
    saveTransactionRecovery({ hash, kind, projectId, amount });
    recordTransactionStage(`거래 해시 수신 · 전파됨 ${shortAddress(hash)}`);
    await confirmAndSync(hash);
  }

async function runPreparedAction(path: string, body: Record<string, unknown>, projectId: string) {
    if (!currentSession?.csrfToken || !identity || transactionRecovery || transactionLock.current) return;
    transactionLock.current = true;
    setTransactionBusy(true);
    setTransactionError(null);
    setTransactionSteps([]);
    transactionStageRef.current = null;
    recordTransactionStage("서버가 권한과 거래 데이터를 확인하는 중");
    const key = identity;
    try {
      const prepared = await apiRequest<{
        transaction?: { to: `0x${string}`; data: `0x${string}`; value: `0x${string}`; chainId: number };
        approvalTransaction?: { to: `0x${string}`; data: `0x${string}`; value: `0x${string}`; chainId: number };
        escrowTransaction?: { to: `0x${string}`; data: `0x${string}`; value: `0x${string}`; chainId: number };
      }>(path, {
        method: "POST",
        csrfToken: currentSession.csrfToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (identityRef.current !== key) throw new Error("지갑 계정이나 네트워크가 바뀌어 거래를 중단했습니다.");
      if (prepared.approvalTransaction && prepared.escrowTransaction) {
        recordTransactionStage("지갑 서명 요청 · 토큰 승인");
        const approvalHash = await sendTransactionAsync({
          ...prepared.approvalTransaction,
          value: BigInt(prepared.approvalTransaction.value),
        });
        saveTransactionRecovery({
          hash: approvalHash,
          kind: "deposit-approval",
          projectId,
          amount: String(body.amount),
        });
        recordTransactionStage(`토큰 승인 해시 수신 · 전파됨 ${shortAddress(approvalHash)}`);
        recordTransactionStage(`토큰 승인 영수증 확인 중 · ${shortAddress(approvalHash)}`);
        const approvalReceipt = await publicClient?.waitForTransactionReceipt({ hash: approvalHash });
        if (!approvalReceipt || approvalReceipt.status !== "success") {
          window.localStorage.removeItem(`bl-transaction-recovery:${key}`);
          setTransactionRecovery(null);
          throw new Error("토큰 승인 거래가 체인에서 되돌려졌습니다.");
        }
        if (identityRef.current !== key) throw new Error("지갑 계정이나 네트워크가 바뀌어 입금을 중단했습니다.");
        recordTransactionStage(`토큰 승인 영수증 mined · ${shortAddress(approvalHash)}`);
        recordTransactionStage("지갑 서명 요청 · 프로젝트 입금");
        const escrowHash = await sendTransactionAsync({
          ...prepared.escrowTransaction,
          value: BigInt(prepared.escrowTransaction.value),
        });
        saveTransactionRecovery({ hash: escrowHash, kind: "transaction", projectId });
        recordTransactionStage(`프로젝트 입금 해시 수신 · 전파됨 ${shortAddress(escrowHash)}`);
        await confirmAndSync(escrowHash);
      } else if (prepared.transaction) {
        await sendPreparedTransaction(prepared.transaction, projectId);
      } else {
        throw new Error("서버에서 사용할 수 있는 거래를 반환하지 않았습니다.");
      }
    } catch (error) {
      if (identityRef.current === key) {
        recordTransactionFailure(error);
      }
    } finally {
      transactionLock.current = false;
      setTransactionBusy(false);
    }
  }

async function recoverTransaction() {
    if (!transactionRecovery || !identity || !currentSession?.csrfToken || !publicClient || transactionLock.current) return;
    transactionLock.current = true;
    setTransactionBusy(true);
    setTransactionError(null);
    transactionStageRef.current = null;
    try {
      if (transactionRecovery.kind === "deposit-approval") {
        recordTransactionStage(`저장된 토큰 승인 영수증 확인 중 · ${shortAddress(transactionRecovery.hash)}`);
        const receipt = await publicClient.waitForTransactionReceipt({ hash: transactionRecovery.hash });
        if (identityRef.current !== identity) throw new Error("지갑 계정이나 네트워크가 바뀌어 복구를 중단했습니다.");
        if (receipt.status !== "success") {
          window.localStorage.removeItem(`bl-transaction-recovery:${identity}`);
          setTransactionRecovery(null);
          throw new Error("토큰 승인 거래가 체인에서 되돌려져 입금을 진행하지 않았습니다.");
        }
        recordTransactionStage(`저장된 토큰 승인 영수증 mined · ${shortAddress(transactionRecovery.hash)}`);
        const prepared = await apiRequest<{
          escrowTransaction: { to: `0x${string}`; data: `0x${string}`; value: `0x${string}`; chainId: number };
        }>(`/api/projects/${transactionRecovery.projectId}/transactions/deposit`, {
          method: "POST",
          csrfToken: currentSession.csrfToken,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ amount: transactionRecovery.amount }),
        });
        if (identityRef.current !== identity) throw new Error("지갑 계정이나 네트워크가 바뀌어 복구 거래를 중단했습니다.");
        recordTransactionStage("지갑 서명 요청 · 프로젝트 입금 복구");
        const hash = await sendTransactionAsync({
          ...prepared.escrowTransaction,
          value: BigInt(prepared.escrowTransaction.value),
        });
        saveTransactionRecovery({ hash, kind: "transaction", projectId: transactionRecovery.projectId });
        recordTransactionStage(`프로젝트 입금 복구 해시 수신 · 전파됨 ${shortAddress(hash)}`);
        await confirmAndSync(hash);
      } else {
        await confirmAndSync(transactionRecovery.hash);
      }
    } catch (error) {
      if (identityRef.current === identity) {
        recordTransactionFailure(error);
      }
    } finally {
      transactionLock.current = false;
      setTransactionBusy(false);
    }
  }

function amountInBaseUnits(value: string) {
    const normalized = value.trim();
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(normalized)) {
      throw new Error("토큰 수량을 일반 소수 형식으로 입력해 주세요.");
    }
    const fractionalDigits = normalized.split(".")[1]?.length ?? 0;
    if (fractionalDigits > runtime.token.decimals) {
      throw new Error(`소수점 아래는 최대 ${runtime.token.decimals}자리까지 입력할 수 있습니다.`);
    }
    return parseUnits(normalized, runtime.token.decimals).toString();
  }

async function depositFunds() {
    if (!selectedProject) return;
    try {
      await runPreparedAction(
        `/api/projects/${selectedProject.id}/transactions/deposit`,
        { amount: amountInBaseUnits(financeAmount) },
        selectedProject.id,
      );
    } catch (error) {
      setTransactionError(errorMessage(error));
    }
  }

async function withdrawFunds() {
    if (!selectedProject) return;
    try {
      await runPreparedAction(
        `/api/projects/${selectedProject.id}/transactions/withdraw`,
        { amount: amountInBaseUnits(financeAmount) },
        selectedProject.id,
      );
    } catch (error) {
      setTransactionError(errorMessage(error));
    }
  }

async function acceptSelectedReport(report: Report) {
    if (!selectedProject) return;
    try {
      const deadline = Math.floor(new Date(acceptDeadline).getTime() / 1000);
      if (!Number.isSafeInteger(deadline) || deadline <= 0) throw new Error("검토 목표 시각을 입력해 주세요.");
      await runPreparedAction(
        `/api/reports/${report.id}/transactions/accept`,
        { amount: amountInBaseUnits(acceptAmount), deadline: String(deadline) },
        selectedProject.id,
      );
    } catch (error) {
      setTransactionError(errorMessage(error));
    }
  }

async function voteOnReport(report: Report, approved: boolean) {
    if (!selectedProject) return;
    await runPreparedAction(
      `/api/reports/${report.id}/transactions/vote`,
      { approved },
      selectedProject.id,
    );
  }

async function expireReport(report: Report) {
    if (!selectedProject) return;
    await runPreparedAction(`/api/reports/${report.id}/transactions/expire`, {}, selectedProject.id);
  }
return { saveTransactionRecovery, recordTransactionStage, recordTransactionFailure, confirmAndSync, sendPreparedTransaction, runPreparedAction, recoverTransaction, amountInBaseUnits, depositFunds, withdrawFunds, acceptSelectedReport, voteOnReport, expireReport };
}
export type TransactionsActions = ReturnType<typeof createTransactionsActions>;
