import { keccak256, toBytes, toHex } from "viem";
import { apiRequest } from "../../lib/api";
import { Report, errorMessage } from "./shared";

import type { WorkspaceState } from "./use-workspace-state";
export function createReportsActions({ identity, setSelectedProjectId, setSelectedReportId, setSection, setReportProjectId, reportFields, setReportFields, reportFileInput, setReportActionError, setReportActionStatus, setSubmittingReport, pendingReport, setPendingReport, recoveryFile, setRecoveryFile, recoveryFileInput, setRefreshVersion, currentSession, reportProjectIdForAction, pendingReportId, identityRef }: Pick<WorkspaceState, "identity" | "setSelectedProjectId" | "setSelectedReportId" | "setSection" | "setReportProjectId" | "reportFields" | "setReportFields" | "reportFileInput" | "setReportActionError" | "setReportActionStatus" | "setSubmittingReport" | "pendingReport" | "setPendingReport" | "recoveryFile" | "setRecoveryFile" | "recoveryFileInput" | "setRefreshVersion" | "currentSession" | "reportProjectIdForAction" | "pendingReportId" | "identityRef"> ) {
async function submitReport(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!currentSession?.csrfToken || !identity) return;
    const reportFile = reportFileInput.current?.files?.[0] ?? null;
    if (!reportProjectIdForAction) {
      setReportActionError("0x로 시작하는 프로젝트 ID 64자리를 입력해 주세요.");
      return;
    }
    setSubmittingReport(true);
    setReportActionError(null);
    setReportActionStatus("비공개 제보를 저장하는 중");
    const key = identity;
    const projectId = reportProjectIdForAction;
    const reportId = keccak256(toHex(toBytes(crypto.randomUUID())));
    const recoveryKey = `bl-report-recovery:${key}:${projectId}`;
    try {
      window.localStorage.setItem(recoveryKey, reportId);
      const created = await apiRequest<{ report: Report }>(`/api/projects/${projectId}/reports`, {
        method: "POST",
        csrfToken: currentSession.csrfToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...reportFields, reportId }),
      });
      if (identityRef.current !== key) return;
      setPendingReport({ key: recoveryKey, id: created.report.id });
      setSelectedProjectId(projectId);
      setReportProjectId(projectId);
      setSection("inbox");
      setReportFields({ title: "", text: "" });
      if (reportFile) {
        const form = new FormData();
        form.set("file", reportFile);
        const response = await fetch(`/api/reports/${created.report.id}/attachments`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "X-CSRF-Token": currentSession.csrfToken },
          body: form,
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { error?: string } | null;
          throw new Error(body?.error ?? `첨부 파일 저장 실패 (${response.status}).`);
        }
        const uploaded = await response.json() as { reportId?: string; size?: number };
        if (uploaded.reportId !== created.report.id || uploaded.size !== reportFile.size) {
          throw new Error("첨부 파일 응답이 제보와 일치하지 않습니다.");
        }
      }
      if (reportFileInput.current) reportFileInput.current.value = "";
      window.localStorage.removeItem(recoveryKey);
      setPendingReport(null);
      setSelectedReportId(created.report.id);
      setReportActionStatus("제보와 첨부 파일 저장을 확인했습니다.");
      setRefreshVersion((version) => version + 1);
    } catch (error) {
      if (identityRef.current === key) {
        setReportActionError(errorMessage(error));
        setReportActionStatus(null);
      }
    } finally {
      setSubmittingReport(false);
    }
  }

async function recoverReportAttachment() {
    if (!pendingReportId || !recoveryFile || !currentSession?.csrfToken || !identity || !reportProjectIdForAction) return;
    setSubmittingReport(true);
    setReportActionError(null);
    setReportActionStatus("저장된 제보와 첨부 파일 권한 확인 중");
    const key = identity;
    const recoveryKey = pendingReport?.key ?? `bl-report-recovery:${key}:${reportProjectIdForAction}`;
    try {
      await apiRequest(`/api/reports/${pendingReportId}`);
      const form = new FormData();
      form.set("file", recoveryFile);
      const response = await fetch(`/api/reports/${pendingReportId}/attachments`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-CSRF-Token": currentSession.csrfToken },
        body: form,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? `첨부 파일 저장 실패 (${response.status}).`);
      }
      const uploaded = await response.json() as { reportId?: string; size?: number };
      if (uploaded.reportId !== pendingReportId || uploaded.size !== recoveryFile.size) {
        throw new Error("첨부 파일 응답이 제보와 일치하지 않습니다.");
      }
      if (identityRef.current !== key) return;
      window.localStorage.removeItem(recoveryKey);
      setPendingReport(null);
      if (recoveryFileInput.current) recoveryFileInput.current.value = "";
      setRecoveryFile(null);
      setReportActionStatus("저장된 제보에 첨부 파일을 추가했습니다.");
      setRefreshVersion((version) => version + 1);
    } catch (error) {
      if (identityRef.current === key) {
        setReportActionError(errorMessage(error));
        setReportActionStatus(null);
      }
    } finally {
      setSubmittingReport(false);
    }
  }

async function verifyReportRecovery() {
    if (!pendingReportId || !identity || !reportProjectIdForAction) return;
    const recoveryKey = pendingReport?.key ?? `bl-report-recovery:${identity}:${reportProjectIdForAction}`;
    setReportActionError(null);
    try {
      const { report } = await apiRequest<{ report: Report }>(`/api/reports/${pendingReportId}`);
      if (identityRef.current !== identity) return;
      window.localStorage.removeItem(recoveryKey);
      setPendingReport(null);
      setSelectedProjectId(reportProjectIdForAction);
      setSelectedReportId(report.id);
      setSection("inbox");
      setReportActionStatus("저장된 제보를 확인했습니다.");
      setRefreshVersion((version) => version + 1);
    } catch (error) {
      setReportActionError(errorMessage(error));
    }
  }
return { submitReport, recoverReportAttachment, verifyReportRecovery };
}
export type ReportsActions = ReturnType<typeof createReportsActions>;
