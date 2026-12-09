"use client";

import { Vault } from "../../components/v5/vault";
import { AuthGate } from "./auth-gate";
import { shortAddress } from "./shared";
import type { WorkspaceModel } from "./use-workspace-model";

const railStatuses = ["전체", "새 제보", "투표 중", "지급 완료"];

export function HeroScreen({ model }: { model: WorkspaceModel }) {
  const { runtime, connectors, connecting, signing, switchingChain, address, chainId, authActionError, authStatus, currentSession, connectWallet, authenticateWallet, switchToConfiguredChain, retrySession } = model;
  return (
    <main>
      <section aria-labelledby="hero-title" className="hero">
        <div className="side">
          <h1 className="rise" id="hero-title">제보를 수락하면<br />보상이 컨트랙트에<br /><em>먼저 묶입니다.</em></h1>
          <p className="rise d1">
            <b>BountyLock</b>은 스마트 컨트랙트 보안 제보를 받는 프로젝트용 도구입니다. 수락한 제보의 보상은 에스크로에 예약되고, 검토자 3명 중 2명이 승인하면 제보자에게 지급됩니다.
          </p>
          <div className="cta rise d2">
            <a className="btn" href="#workspace">제보함 열기</a>
            <a className="tl" href="#workspace">수락 화면 보기 <span aria-hidden="true">→</span></a>
          </div>
        </div>
        <Vault className="rise d2" label="유리 자물쇠 안에 BLT 코인이 쌓여 있고, 예약 가능 코인이 보상 예약 칸으로 옮겨 가 잠기는 장면">
          <div className="vcap">
            <span className="cap"><b>지금 잠겨 있는 보상</b></span>
            <span className="big num">—<small>{runtime.token.symbol}</small></span>
          </div>
          <ul className="legend">
            <li><i className="k-av" />예약 가능 —</li>
            <li><i className="k-re" />보상 예약 —</li>
            <li><i className="k-pa" />지급 완료 —</li>
          </ul>
        </Vault>
      </section>

      <div className="stage" id="workspace">
        <div aria-hidden="true" className="beam" />
        <div className="app">
          <aside aria-label="워크스페이스 탐색" className="rail">
            <div className="proj">
              <i aria-hidden="true" />
              <div>
                <b>워크스페이스</b>
                <small>{address ? shortAddress(address) : "지갑 연결 전"}</small>
              </div>
            </div>
            <h6>제보</h6>
            {railStatuses.map((label, index) => (
              <span className={`ln${index === 0 ? " on" : ""}`} key={label}>{label}<span className="num">—</span></span>
            ))}
          </aside>
          <section aria-labelledby="workspace-list-title" className="main">
            <div className="mh">
              <h2 className="h2" id="workspace-list-title">제보함</h2>
              <span className="mono">Escrow {shortAddress(runtime.bountyLockAddress)}</span>
            </div>
            <div className="gate">
              <AuthGate
                address={address}
                authActionError={authActionError}
                authStatus={authStatus}
                chainId={chainId}
                connect={connectWallet}
                connecting={connecting}
                connectorsAvailable={connectors.some((connector) => connector.type === "injected")}
                onAuthenticate={authenticateWallet}
                onRetrySession={retrySession}
                onSwitchChain={switchToConfiguredChain}
                runtimeChainId={runtime.chainId}
                sessionError={currentSession?.error}
                signing={signing}
                switchingChain={switchingChain}
              />
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
