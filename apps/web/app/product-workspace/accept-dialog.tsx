"use client";

import { useEffect, useRef } from "react";
import { Vault } from "../../components/v5/vault";
import { shortAddress } from "./shared";
import type { WorkspaceModel } from "./use-workspace-model";
import { escrowTotals, groupedAmount, parsedAmount, projectLabel, reportNumber } from "./v5-format";
import { BeforeAfter } from "./v5-parts";

export function AcceptDialog({ model, open, onClose }: { model: WorkspaceModel; open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const { runtime, reportDetail, selectedProject, reports, acceptAmount, transactionBusy, transactionRecovery, acceptSelectedReport } = model;
  const report = reportDetail?.report ?? null;
  const decimals = runtime.token.decimals;
  const amount = parsedAmount(acceptAmount, decimals);
  const ready = open && Boolean(report && selectedProject && amount);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (ready && !dialog.open) dialog.showModal();
    if (!ready && dialog.open) dialog.close();
  }, [ready]);

  const totals = escrowTotals(selectedProject, reports);

  async function confirm() {
    if (!report) return;
    await acceptSelectedReport(report);
    onClose();
  }

  return (
    <dialog aria-labelledby="accept-title" className="modal" onClose={onClose} ref={dialogRef}>
      {ready && report && selectedProject && amount ? (
        <>
          <div className="sh-h">
            <span className="mono">제보 수락 · {reportNumber(report.id)}</span>
            <button aria-label="닫기" className="x" onClick={onClose} type="button">×</button>
          </div>
          <h2 id="accept-title">{report.title}</h2>
          <Vault label="유리 자물쇠 안으로 코인이 들어가 잠기는 장면" mini />
          <div className="amt-big">
            <span className="num">{groupedAmount(amount, decimals)}</span>
            <small>{runtime.token.symbol}</small>
          </div>
          <p className="amt-cap">
            서명하면 이 금액이 {projectLabel(selectedProject.id)} 에스크로에 잠깁니다. 검토자 3명 중 2명이 승인하면 {shortAddress(report.author)}에게 지급돼요.
          </p>
          {totals ? <BeforeAfter amount={amount} decimals={decimals} totals={totals} /> : null}
          <div className="gas">
            <span>지갑 서명 1회</span>
            <span>예상 수수료는 지갑에서 확인</span>
          </div>
          <div className="acts">
            <button className="ghost" onClick={onClose} type="button">취소</button>
            <button
              aria-busy={transactionBusy}
              className="btn ac"
              disabled={transactionBusy || Boolean(transactionRecovery)}
              onClick={() => void confirm()}
              type="button"
            >
              {transactionBusy ? "서명 확인 중" : "서명하고 예약"}
            </button>
          </div>
        </>
      ) : null}
    </dialog>
  );
}
