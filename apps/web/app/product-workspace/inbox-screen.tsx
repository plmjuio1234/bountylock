"use client";

import Link from "next/link";
import { useState } from "react";
import { Button, Panel } from "../../components/ui";
import { AcceptDialog } from "./accept-dialog";
import { InboxDetail } from "./inbox-detail";
import { PublicBoard } from "./public-board";
import { ReportSort, reportSortOptions, shortAddress } from "./shared";
import { TransactionFeedback } from "./transaction-feedback";
import type { WorkspaceModel } from "./use-workspace-model";
import { escrowTotals, groupedAmount, projectLabel, reportNumber, statusTone } from "./v5-format";
import { SectionNav } from "./v5-nav";
import { EscrowBar, StatusText } from "./v5-parts";
import { WorkspaceForms } from "./workspace-forms";

export function InboxScreen({ model }: { model: WorkspaceModel }) {
  const [acceptOpen, setAcceptOpen] = useState(false);
  return (
    <main className="stage pg" id="workspace">
      <div aria-hidden="true" className="beam" />
      <div className="app app3">
        <InboxRail model={model} />
        <section aria-labelledby="workspace-list-title" className="main">
          <InboxHeading model={model} />
          <SectionNav className="secnav" model={model} />
          <TransactionFeedback model={model} />
          {model.section === "board" ? (
            <PublicBoard
              onSubmitTo={(projectId) => {
                model.setReportProjectId(projectId);
                model.setSection("inbox");
              }}
            />
          ) : <InboxBody model={model} />}
          <WorkspaceForms model={model} />
        </section>
        <InboxDetail model={model} onOpenAccept={() => setAcceptOpen(true)} />
      </div>
      <AcceptDialog model={model} onClose={() => setAcceptOpen(false)} open={acceptOpen} />
    </main>
  );
}

function InboxHeading({ model }: { model: WorkspaceModel }) {
  const { runtime, projects, projectOptions, selectedProject, setSelectedProjectId, setSelectedReportId, setSection } = model;
  return (
    <div className="mh">
      <h1 className="h2" id="workspace-list-title">제보함</h1>
      {projects.length > 1 ? (
        <select
          aria-label="프로젝트 선택"
          className="picker"
          onChange={(event) => {
            setSelectedProjectId(event.currentTarget.value);
            setSelectedReportId("");
            setSection("inbox");
          }}
          value={selectedProject?.id ?? ""}
        >
          {projectOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      ) : null}
      <span className="mono">Escrow {shortAddress(runtime.bountyLockAddress)}</span>
    </div>
  );
}

function InboxRail({ model }: { model: WorkspaceModel }) {
  const { runtime, reports, section, setSection, selectedProject, isOwner, canSeeProjectFinance, walletBalance, walletBalanceKey, setWalletBalanceRefreshVersion } = model;
  const count = (statuses: string[]) => reports.filter((report) => statuses.includes(report.status.toLowerCase())).length;
  const loaded = Boolean(selectedProject) && model.reportsRemote?.key === model.projectReportsKey && model.reportsRemote?.status === "ready";
  const value = (n: number) => (loaded ? n : "—");
  return (
    <aside aria-label="워크스페이스 탐색" className="rail">
      <div className="proj">
        <i aria-hidden="true" />
        <div>
          <b>{selectedProject?.title ?? "워크스페이스"}</b>
          <small>{selectedProject ? projectLabel(selectedProject.id) : "프로젝트 없음"}</small>
        </div>
      </div>
      <h6>제보</h6>
      <button aria-current={section === "inbox" ? "page" : undefined} className={`ln${section === "inbox" ? " on" : ""}`} onClick={() => setSection("inbox")} type="button">
        전체<span className="num">{value(reports.length)}</span>
      </button>
      <button aria-current={section === "board" ? "page" : undefined} className={`ln${section === "board" ? " on" : ""}`} onClick={() => setSection("board")} type="button">
        공개 보드
      </button>
      <span className="ln">새 제보<span className="num">{value(count(["submitted", "received"]))}</span></span>
      <span className="ln">투표 중<span className="num">{value(count(["pending", "accepted"]))}</span></span>
      <span className="ln">지급 완료<span className="num">{value(count(["paid"]))}</span></span>
      {selectedProject && (canSeeProjectFinance || isOwner) ? <h6>에스크로</h6> : null}
      {selectedProject && canSeeProjectFinance ? (
        <button aria-current={section === "funds" ? "page" : undefined} className={`ln${section === "funds" ? " on" : ""}`} onClick={() => setSection("funds")} type="button">
          입금 내역
        </button>
      ) : null}
      {selectedProject && isOwner ? (
        <button aria-current={section === "settings" ? "page" : undefined} className={`ln${section === "settings" ? " on" : ""}`} onClick={() => setSection("settings")} type="button">
          검토자
        </button>
      ) : null}
      <h6>지갑</h6>
      <button
        aria-label="지갑 잔액 새로고침"
        className="ln"
        disabled={!walletBalanceKey || walletBalance?.status === "loading"}
        onClick={() => setWalletBalanceRefreshVersion((version) => version + 1)}
        type="button"
      >
        내 지갑
        <span className="num">
          {walletBalance?.status === "ready"
            ? `${groupedAmount(walletBalance.data, runtime.token.decimals)} ${runtime.token.symbol}`
            : walletBalance?.status === "error" ? "확인 실패" : "확인 중"}
        </span>
      </button>
      {process.env.NODE_ENV === "development" ? (
        <Link className="ln" href="/dev/workspace">개발 진단</Link>
      ) : null}
    </aside>
  );
}

function InboxBody({ model }: { model: WorkspaceModel }) {
  const { projectsRemote, projectsKey, selectedProject, retrySession } = model;
  if (projectsRemote?.key !== projectsKey || projectsRemote.status === "loading") {
    return <p aria-live="polite" className="empty" role="status">프로젝트 권한과 목록을 불러오는 중입니다.</p>;
  }
  if (projectsRemote.status === "error") {
    return (
      <Panel title="프로젝트 목록을 불러오지 못했습니다">
        <p role="alert">{projectsRemote.error}</p>
        <Button onClick={() => void retrySession()} variant="neutral">세션 다시 확인</Button>
      </Panel>
    );
  }
  if (!selectedProject) {
    return (
      <Panel eyebrow="접근 가능한 프로젝트" title="표시할 프로젝트가 없습니다">
        <p>현재 지갑에 연결된 프로젝트가 없습니다. 새 제보는 프로젝트 목록을 탐색하는 대신 이미 알고 있는 프로젝트 ID로 제출해 주세요.</p>
      </Panel>
    );
  }
  return (
    <>
      <EscrowStrip model={model} />
      <ReportControls model={model} />
      <ReportTable model={model} />
    </>
  );
}

function EscrowStrip({ model }: { model: WorkspaceModel }) {
  const { runtime, selectedProject, reports } = model;
  const decimals = runtime.token.decimals;
  const symbol = runtime.token.symbol;
  const totals = escrowTotals(selectedProject, reports);
  const cell = (value: bigint | undefined) => (
    <strong className="num">{value === undefined ? "—" : groupedAmount(value, decimals)}<small>{symbol}</small></strong>
  );
  return (
    <div aria-label="에스크로 잔액" className="esc" role="group">
      <div className="tot">
        <span className="lbl">에스크로 총액</span>
        {cell(totals?.total)}
        {totals ? <EscrowBar decimals={decimals} totals={totals} /> : null}
      </div>
      <div><span className="lbl"><i className="k-av" />예약 가능</span>{cell(totals?.available)}</div>
      <div><span className="lbl"><i className="k-re" />보상 예약</span>{cell(totals?.reserved)}</div>
      <div><span className="lbl"><i className="k-pa" />지급 완료</span>{cell(totals?.paid)}</div>
    </div>
  );
}

function ReportControls({ model }: { model: WorkspaceModel }) {
  const { reportSearch, setReportSearch, reportSort, setReportSort } = model;
  return (
    <div aria-label="제보 검색 및 정렬" className="ctl" role="group">
      <input
        aria-label="제보 검색"
        onChange={(event) => setReportSearch(event.target.value)}
        placeholder="제목 또는 제보 내용 검색"
        type="search"
        value={reportSearch}
      />
      <select aria-label="정렬" onChange={(event) => setReportSort(event.currentTarget.value as ReportSort)} value={reportSort}>
        {reportSortOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      {reportSearch ? (
        <button className="clear" onClick={() => setReportSearch("")} type="button">검색 지우기</button>
      ) : null}
    </div>
  );
}

function ReportTable({ model }: { model: WorkspaceModel }) {
  const { runtime, reportsRemote, projectReportsKey, reportSearch, selectedProject, selectedReport, sortedReports, setSelectedReportId, setSection } = model;
  if (!selectedProject) return null;
  if (reportsRemote?.key !== projectReportsKey || reportsRemote.status === "loading") {
    return <p aria-live="polite" className="empty" role="status">제보 목록을 불러오는 중입니다.</p>;
  }
  if (reportsRemote.status === "error") {
    return <p className="empty" role="alert">{reportsRemote.error}</p>;
  }
  if (sortedReports.length === 0) {
    return (
      <p className="empty">
        {reportSearch.trim()
          ? `"${reportSearch.trim()}" 검색 결과가 없습니다.`
          : "이 프로젝트에서 현재 지갑으로 확인할 수 있는 제보가 없습니다."}
      </p>
    );
  }
  return (
    <div className="tbl">
      <div aria-hidden="true" className="tr th">
        <span>번호</span><span>제보</span><span>상태</span><span>투표</span><span className="amt">보상</span>
      </div>
      <ol aria-label={`${selectedProject.title} 제보 목록`}>
        {sortedReports.map((report) => {
          const selected = report.id === selectedReport?.id;
          return (
            <li key={report.id}>
              <button
                aria-current={selected ? "page" : undefined}
                className={`tr${selected ? " sel" : ""}`}
                onClick={() => {
                  setSelectedReportId(report.id);
                  setSection("inbox");
                }}
                type="button"
              >
                <span className="mono no">{reportNumber(report.id)}</span>
                <span className="t"><b>{shortAddress(report.author)}</b><span>{report.title}</span></span>
                <StatusText status={statusTone(report.status)} />
                <span aria-label={`승인 ${report.approvals} · 반려 ${report.rejections}`} className="vote" role="img">
                  {[0, 1, 2].map((slot) => (
                    <i className={slot < report.approvals ? "y" : slot < report.approvals + report.rejections ? "n" : ""} key={slot} />
                  ))}
                </span>
                <span className="amt num">
                  {report.agreedAmount === null ? "—" : `${groupedAmount(report.agreedAmount, runtime.token.decimals)} ${runtime.token.symbol}`}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
