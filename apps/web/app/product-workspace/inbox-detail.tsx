"use client";

import { AttachmentRow, Button, Panel } from "../../components/ui";
import { ProjectContext } from "./project-context";
import { ProjectSettings } from "./project-settings";
import { deadlineFormatter, fileSize, shortAddress } from "./shared";
import type { WorkspaceModel } from "./use-workspace-model";
import { escrowTotals, groupedAmount, parsedAmount, reportNumber, shortDate, splitReportText, statusTone } from "./v5-format";
import { BeforeAfter, LockGlyph, StatusText } from "./v5-parts";

export function InboxDetail({ model, onOpenAccept }: { model: WorkspaceModel; onOpenAccept: () => void }) {
  return (
    <section aria-label="제보 상세" className="detail">
      <DetailContent model={model} onOpenAccept={onOpenAccept} />
    </section>
  );
}

function DetailContent({ model, onOpenAccept }: { model: WorkspaceModel; onOpenAccept: () => void }) {
  const { runtime, projectsRemote, section, projectActionError, projectActionStatus, transactionBusy, transactionRecovery, financeAmount, setFinanceAmount, selectedProject, selectedReport, isOwner, projectActionBusy, depositFunds, withdrawFunds, saveProjectMetadata, detailRemote, reportDetailKey, reportDetail } = model;
  if (projectsRemote?.status === "ready" && !selectedProject) {
    return (
      <Panel eyebrow="워크스페이스" title="프로젝트를 선택할 수 없습니다">
        <p>프로젝트 목록은 인증된 API가 반환한 결과만 사용합니다.</p>
      </Panel>
    );
  }
  if (section === "settings" && selectedProject) {
    return (
      <ProjectSettings
        busy={projectActionBusy}
        error={projectActionError}
        key={selectedProject.id}
        onSave={(values) => void saveProjectMetadata(values)}
        project={selectedProject}
        status={projectActionStatus}
      />
    );
  }
  if (section === "funds" && selectedProject) {
    return (
      <ProjectContext
        amountValue={financeAmount}
        financeEditable={isOwner}
        onAmountChange={setFinanceAmount}
        onDeposit={() => void depositFunds()}
        onWithdraw={() => void withdrawFunds()}
        project={selectedProject}
        section={section}
        tokenDecimals={runtime.token.decimals}
        tokenSymbol={runtime.token.symbol}
        transactionBusy={transactionBusy}
        transactionsLocked={Boolean(transactionRecovery)}
      />
    );
  }
  if (!selectedReport) {
    return (
      <p className="empty">
        {selectedProject
          ? "목록에서 권한이 확인된 제보를 선택하면 상세 내용을 표시합니다."
          : "프로젝트가 준비되면 선택한 프로젝트와 실제 제보가 여기에 표시됩니다."}
      </p>
    );
  }
  if (detailRemote?.key !== reportDetailKey || detailRemote.status === "loading") {
    return <p aria-live="polite" className="empty" role="status">선택한 제보의 비공개 상세를 확인하는 중입니다.</p>;
  }
  if (detailRemote.status === "error") {
    return <p className="empty" role="alert">{detailRemote.error}</p>;
  }
  return reportDetail ? <ReportPanel model={model} onOpenAccept={onOpenAccept} /> : null;
}

function ReportPanel({ model, onOpenAccept }: { model: WorkspaceModel; onOpenAccept: () => void }) {
  const { runtime, address, historyRemote, reportHistoryKey, hasVotedOnSelectedReport, isOwner, isReviewer, transactionBusy, transactionRecovery, acceptAmount, setAcceptAmount, acceptDeadline, setAcceptDeadline, selectedProject, reportDetail, reports, voteOnReport, expireReport } = model;
  if (!reportDetail || !selectedProject) return null;
  const { report } = reportDetail;
  const decimals = runtime.token.decimals;
  const symbol = runtime.token.symbol;
  const { code, prose } = splitReportText(report.text);
  const historyReady = historyRemote?.key === reportHistoryKey && historyRemote.status === "ready";
  const canAccept = isOwner && report.status === "submitted";
  const canVote = isReviewer && report.status === "pending" && historyReady && !hasVotedOnSelectedReport;
  const isAuthor = Boolean(address) && report.author.toLowerCase() === address?.toLowerCase();
  const deadlinePassed = report.deadline !== null && Number(report.deadline) * 1000 < model.now;
  const canExpire = report.status === "pending" && deadlinePassed && (isOwner || isReviewer || isAuthor);
  const locked = transactionBusy || Boolean(transactionRecovery);
  const amount = parsedAmount(acceptAmount, decimals);
  const totals = escrowTotals(selectedProject, reports);
  const agreed = report.agreedAmount === null ? null : `${groupedAmount(report.agreedAmount, decimals)} ${symbol}`;
  return (
    <>
      <div className="sh-h">
        <span className="mono">{reportNumber(report.id)} · {shortDate(report.submittedAt)}</span>
        <StatusText status={statusTone(report.status)} />
      </div>
      <h2 id="workspace-detail-title">{report.title}</h2>
      <dl className="meta">
        <div><dt>제보자</dt><dd><span className="mono" title={report.author}>{shortAddress(report.author)}</span></dd></div>
        <div><dt>{agreed ? "합의 보상" : "요청 보상"}</dt><dd className="num">{agreed ?? "합의 전"}</dd></div>
        {report.status.toLowerCase() === "pending" ? (
          <div><dt>투표</dt><dd className="num">승인 {report.approvals}/{selectedProject.threshold} · 반려 {report.rejections}</dd></div>
        ) : null}
        {report.deadline ? (
          <div><dt>검토 목표 시각</dt><dd>{deadlineFormatter.format(new Date(Number(report.deadline) * 1000))} KST</dd></div>
        ) : null}
      </dl>
      {code ? <pre className="code">{code}</pre> : null}
      {prose ? <p className="note">{prose}</p> : null}
      {canAccept ? (
        <>
          <div className="fields">
            <label>
              보상 수량 ({symbol})
              <input disabled={locked} inputMode="decimal" onChange={(event) => setAcceptAmount(event.target.value)} placeholder="예: 12.5" value={acceptAmount} />
            </label>
            <label>
              검토 목표 시각
              <input disabled={locked} onChange={(event) => setAcceptDeadline(event.target.value)} type="datetime-local" value={acceptDeadline} />
            </label>
          </div>
          <p className="hint">목표 시각은 브라우저 현지 시각으로 입력하고, 저장된 값은 한국 표준시(KST)로 표시합니다.</p>
          {totals && amount ? <BeforeAfter amount={amount} className="dcmp" decimals={decimals} totals={totals} /> : null}
          <div className="sh-lock">
            <LockGlyph />
            수락하면 에스크로에 잠김
            <span className="num">{amount ? `${groupedAmount(amount, decimals)} ${symbol}` : `— ${symbol}`}</span>
          </div>
          <div className="acts">
            <button className="btn ac" disabled={locked || !amount || !acceptDeadline} onClick={onOpenAccept} type="button">
              {amount ? `수락하고 ${groupedAmount(amount, decimals)} ${symbol} 예약` : "수락하고 보상 예약"}
            </button>
          </div>
        </>
      ) : agreed ? (
        <div className="sh-lock">
          <LockGlyph />
          {report.status.toLowerCase() === "paid"
            ? "지급 완료"
            : report.status.toLowerCase() === "expired" ? "기한 만료로 예약 해제" : "에스크로에 잠긴 보상"}
          <span className="num">{agreed}</span>
        </div>
      ) : null}
      {canVote ? (
        <div className="acts">
          <button className="btn ac" disabled={locked} onClick={() => void voteOnReport(report, true)} type="button">승인 투표</button>
          <button className="ghost" disabled={locked} onClick={() => void voteOnReport(report, false)} type="button">반려 투표</button>
        </div>
      ) : null}
      {canExpire ? (
        <>
          <p className="hint">검토 목표 시각이 지났지만 승인 기준에 닿지 않았습니다. 만료 정산하면 예약된 보상이 프로젝트 예약 가능 잔액으로 돌아갑니다.</p>
          <div className="acts">
            <button className="ghost" disabled={locked} onClick={() => void expireReport(report)} type="button">기한 만료 정산</button>
          </div>
        </>
      ) : null}
      <ReportReviewers model={model} />
      <ReportAttachments model={model} />
      <ReportHistory model={model} />
    </>
  );
}

function ReportReviewers({ model }: { model: WorkspaceModel }) {
  const { historyRemote, reportHistoryKey, reportHistory, selectedProject } = model;
  if (!selectedProject) return null;
  const historyError = historyRemote?.key === reportHistoryKey && historyRemote.status === "error";
  const historyLoading = historyRemote?.key !== reportHistoryKey || historyRemote.status === "loading";
  return (
    <section aria-labelledby="report-reviewers-title" className="dsec">
      <h3 id="report-reviewers-title">지정 검토자 ({selectedProject.reviewers.length}명 중 {selectedProject.threshold}명 승인 시 지급)</h3>
      <dl className="meta">
        {selectedProject.reviewers.map((reviewer, index) => {
          const vote = historyLoading || historyError
            ? null
            : reportHistory.find((entry) =>
              entry.projectionStatus === "applied" &&
              entry.event === "VoteCast" &&
              entry.reviewer?.toLowerCase() === reviewer.toLowerCase(),
            );
          return (
            <div key={reviewer}>
              <dt>검토자 {index + 1} <span className="mono" title={reviewer}>{shortAddress(reviewer)}</span></dt>
              <dd className={vote ? (vote.approved ? "yes" : "no") : undefined}>
                {historyError ? "확인 불가" : historyLoading ? "확인 중" : vote ? (vote.approved ? "승인" : "반려") : "대기"}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

function ReportAttachments({ model }: { model: WorkspaceModel }) {
  const { reportDetail } = model;
  if (!reportDetail) return null;
  const { report, attachments } = reportDetail;
  return (
    <section aria-labelledby="report-attachments-title" className="dsec">
      <h3 id="report-attachments-title">첨부 파일</h3>
      {attachments.length ? (
        attachments.map((attachment) => (
          <AttachmentRow
            fileName={attachment.filename}
            fileSize={fileSize(attachment.size)}
            fileType={attachment.contentType}
            href={`/api/reports/${report.id}/attachments/${attachment.id}`}
            key={attachment.id}
          />
        ))
      ) : (
        <p className="note">첨부 파일이 없습니다.</p>
      )}
    </section>
  );
}

function ReportHistory({ model }: { model: WorkspaceModel }) {
  const { historyRemote, reportHistoryKey, reportHistory, setRefreshVersion } = model;
  const historyError = historyRemote?.key === reportHistoryKey && historyRemote.status === "error" ? historyRemote.error : null;
  const historyLoading = historyRemote?.key !== reportHistoryKey || historyRemote.status === "loading";
  return (
    <details className="dsec hist">
      <summary>체인 거래 이력</summary>
      {historyError ? (
        <div className="hist-err">
          <p role="alert">{historyError}</p>
          <p>검토자 서명과 투표 여부를 확인할 수 없습니다.</p>
          <Button onClick={() => setRefreshVersion((version) => version + 1)} variant="neutral">이력 다시 불러오기</Button>
        </div>
      ) : historyLoading ? (
        <p aria-live="polite" role="status">거래 이력 확인 중</p>
      ) : reportHistory.length ? (
        <ol>
          {reportHistory.map((entry) => {
            const applied = entry.projectionStatus === "applied";
            const eventLabel = entry.event === "ReportAccepted"
              ? "보상 합의"
              : entry.event === "VoteCast"
                ? `${entry.approved ? "승인" : "반려"} 투표`
                : entry.event === "ReportSettled"
                  ? "결과 정산"
                  : entry.event;
            const projectionLabel = entry.projectionStatus === "applied"
              ? "검증 완료"
              : entry.projectionStatus === "pending"
                ? "검증 대기"
                : entry.projectionStatus === "unassociated"
                  ? "연결 정보 없음"
                  : "검증 격리";
            return (
              <li data-projection-status={entry.projectionStatus} key={`${entry.txHash}:${entry.logIndex}`}>
                <b>{applied ? eventLabel : "검증되지 않은 체인 감사 기록"}</b>
                {!applied ? <small>{entry.event} 이벤트</small> : null}
                <span className="mono">{entry.txHash}</span>
                <small>{projectionLabel} · 블록 {entry.blockNumber}</small>
              </li>
            );
          })}
        </ol>
      ) : (
        <p>기록된 체인 거래가 없습니다.</p>
      )}
    </details>
  );
}
