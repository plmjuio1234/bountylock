"use client";

import { Button, Panel } from "../../components/ui";
import { shortAddress } from "./shared";

type AuthGateProps = {
  address?: string;
  authActionError: string | null;
  authStatus: string;
  chainId?: number;
  connect: () => Promise<void>;
  connecting: boolean;
  connectorsAvailable: boolean;
  onAuthenticate: () => Promise<void>;
  onRetrySession: () => Promise<void>;
  onSwitchChain: () => Promise<void>;
  runtimeChainId: number;
  signing: boolean;
  switchingChain: boolean;
  sessionError?: string;
};

export function AuthGate(props: AuthGateProps) {
if (props.authStatus === "disconnected") return <DisconnectedGate {...props} />;
if (props.authStatus === "wrong-chain") return <WrongChainGate {...props} />;
if (props.authStatus === "restoring") return <RestoringGate {...props} />;
if (props.authStatus === "failed") return <FailedGate {...props} />;
return <SignatureGate {...props} />;
}

function DisconnectedGate({ authActionError, connect, connecting, connectorsAvailable }: Pick<AuthGateProps, "authActionError" | "connect" | "connecting" | "connectorsAvailable">) {
return (
      <Panel eyebrow="지갑 연결" title="지갑으로 워크스페이스 열기">
        <p>소유, 검토, 작성 권한은 연결된 지갑과 서버 세션으로 확인합니다.</p>
        {connectorsAvailable ? (
          <Button aria-busy={connecting} disabled={connecting} onClick={() => void connect()} variant="primary">
            {connecting ? "지갑 연결 중" : "지갑 연결"}
          </Button>
        ) : (
          <p role="alert">브라우저 지갑을 찾지 못했습니다. 지갑을 설치하거나 연결 상태를 확인해 주세요.</p>
        )}
        {authActionError ? <p role="alert">{authActionError}</p> : null}
      </Panel>
    );
}

function WrongChainGate({ authActionError, chainId, onSwitchChain, runtimeChainId, switchingChain }: Pick<AuthGateProps, "authActionError" | "chainId" | "onSwitchChain" | "runtimeChainId" | "switchingChain">) {
return (
      <Panel eyebrow="네트워크 확인" title="프로젝트 체인으로 전환해 주세요">
        <p>
          연결된 체인은 {chainId ?? "확인되지 않음"}입니다. 서버가 구성한 체인 {runtimeChainId}에서만 인증하고 거래할 수 있습니다.
        </p>
        <Button aria-busy={switchingChain} disabled={switchingChain} onClick={() => void onSwitchChain()} variant="primary">
          {switchingChain ? "네트워크 전환 중" : `체인 ${runtimeChainId}로 전환`}
        </Button>
        {authActionError ? <p role="alert">{authActionError}</p> : null}
      </Panel>
    );
}

function RestoringGate({ address }: Pick<AuthGateProps, "address">) {
return (
      <Panel eyebrow="세션" title="지갑 세션 확인 중">
        <p aria-live="polite" role="status">{address ? `${shortAddress(address)} 세션을 확인합니다.` : "현재 지갑을 확인합니다."}</p>
      </Panel>
    );
}

function FailedGate({ onRetrySession, sessionError }: Pick<AuthGateProps, "onRetrySession" | "sessionError">) {
return (
      <Panel eyebrow="세션 오류" title="세션을 확인하지 못했습니다">
        <p role="alert">{sessionError ?? "서버 세션 확인 중 오류가 발생했습니다."}</p>
        <Button onClick={() => void onRetrySession()} variant="neutral">
          다시 확인
        </Button>
      </Panel>
    );
}

function SignatureGate({ authActionError, onAuthenticate, signing }: Pick<AuthGateProps, "authActionError" | "onAuthenticate" | "signing">) {
return (
    <Panel eyebrow="지갑 서명" title="서버 challenge에 서명해 주세요">
      <p>서버가 발급한 로그인 메시지 원문에 서명해야 비공개 프로젝트와 제보를 불러옵니다.</p>
      <Button aria-busy={signing} disabled={signing} onClick={() => void onAuthenticate()} variant="primary">
        {signing ? "서명 확인 중" : "지갑 인증"}
      </Button>
      {authActionError ? <p role="alert">{authActionError}</p> : null}
    </Panel>
  );
}
