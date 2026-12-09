"use client";

import Link from "next/link";
import { shortAddress } from "./shared";
import type { WorkspaceModel } from "./use-workspace-model";
import type { WorkspaceSection } from "./shared";

export function V5Nav({ model }: { model: WorkspaceModel }) {
  const { runtime, address, connected, authenticated, authStatus, connecting, connectors, disconnecting, connectWallet, logoutAndDisconnect } = model;
  return (
    <header className="nav">
      <Link aria-label="BountyLock 워크스페이스 홈" className="logo" href="/">
        <i aria-hidden="true" />
        BountyLock
      </Link>
      {authStatus === "ready" ? <SectionNav model={model} /> : (
        <nav aria-label="주요 메뉴">
          <a href="#workspace">제보함</a>
          <a href="#board">공개 보드</a>
          <a href="#workspace">에스크로</a>
          <a href="#workspace">프로젝트 설정</a>
        </nav>
      )}
      <div className="sp" />
      <span className="net"><b aria-hidden="true" />로컬 체인 {runtime.chainId}</span>
      {connected && address ? (
        <span className="wal" title={address}>{shortAddress(address)}</span>
      ) : (
        <button
          aria-busy={connecting}
          className="wal"
          disabled={connecting || connectors.length === 0}
          onClick={() => void connectWallet()}
          type="button"
        >
          {connecting ? "지갑 연결 중" : "지갑 연결"}
        </button>
      )}
      {authenticated || connected ? (
        <button className="out" disabled={disconnecting} onClick={() => void logoutAndDisconnect()} type="button">
          {authenticated ? "로그아웃" : "지갑 연결 해제"}
        </button>
      ) : null}
    </header>
  );
}

export function SectionNav({ model, className }: { model: WorkspaceModel; className?: string }) {
  const { section, setSection, selectedProject, isOwner, canSeeProjectFinance } = model;
  const item = (value: WorkspaceSection, label: string) => (
    <button aria-current={section === value ? "page" : undefined} onClick={() => setSection(value)} type="button">
      {label}
    </button>
  );
  return (
    <nav aria-label="주요 메뉴" className={className}>
      {item("inbox", "제보함")}
      {item("board", "공개 보드")}
      {selectedProject && canSeeProjectFinance ? item("funds", "에스크로") : null}
      {selectedProject && isOwner ? item("settings", "프로젝트 설정") : null}
    </nav>
  );
}
