import { apiRequest, readCsrfCookie } from "../../lib/api";
import { errorMessage } from "./shared";

import type { WorkspaceState } from "./use-workspace-state";
export function createAuthActions({ runtime, connectors, connectAsync, disconnectAsync, signMessageAsync, switchChainAsync, address, chainId, identity, authRequestControllerRef, setSession, setSessionRetry, setAuthActionError, setProjectsRemote, setReportsRemote, setDetailRemote, setRefreshVersion, currentSession, authenticated, identityRef }: Pick<WorkspaceState, "runtime" | "connectors" | "connectAsync" | "disconnectAsync" | "signMessageAsync" | "switchChainAsync" | "address" | "chainId" | "identity" | "authRequestControllerRef" | "setSession" | "setSessionRetry" | "setAuthActionError" | "setProjectsRemote" | "setReportsRemote" | "setDetailRemote" | "setRefreshVersion" | "currentSession" | "authenticated" | "identityRef"> ) {
async function connectWallet() {
    setAuthActionError(null);
    const injectedConnector = connectors.find((connector) => connector.type === "injected");
    if (!injectedConnector) {
      setAuthActionError("브라우저 지갑을 찾지 못했습니다. 지갑을 설치하거나 연결 상태를 확인해 주세요.");
      return;
    }
    try {
      await connectAsync({ connector: injectedConnector });
    } catch (error) {
      setAuthActionError(errorMessage(error));
    }
  }

async function authenticateWallet() {
    if (!address || chainId !== runtime.chainId || !identity) return;
    const key = identity;
    const controller = new AbortController();
    authRequestControllerRef.current?.abort();
    authRequestControllerRef.current = controller;
    setAuthActionError(null);
    setSession({ identity: key, status: "restoring" });
    try {
      const challenge = await apiRequest<{ nonce: string; message: string }>("/api/auth/challenge", {
        signal: controller.signal,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address, chainId }),
      });
      if (controller.signal.aborted || identityRef.current !== key) return;
      const signature = await signMessageAsync({ message: challenge.message });
      if (identityRef.current !== key) {
        setAuthActionError("서명 중 지갑 계정이나 네트워크가 바뀌어 인증을 중단했습니다.");
        return;
      }
      const verified = await apiRequest<{ address: string; chainId: number; csrfToken: string }>(
        "/api/auth/verify",
        {
          signal: controller.signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ nonce: challenge.nonce, signature }),
        },
      );
      if (
        identityRef.current !== key ||
        verified.address.toLowerCase() !== address.toLowerCase() ||
        verified.chainId !== chainId
      ) {
        setAuthActionError("인증 응답의 지갑 정보가 현재 연결과 달라 세션을 표시하지 않았습니다.");
        return;
      }
      const csrfToken = verified.csrfToken || readCsrfCookie();
      if (!csrfToken) throw new Error("인증은 완료됐지만 보호된 요청 토큰을 확인하지 못했습니다.");
      setRefreshVersion((version) => version + 1);
      setSession({ identity: key, status: "ready", csrfToken });
    } catch (error) {
      if (!controller.signal.aborted && identityRef.current === key) {
        setSession({ identity: key, status: "needs-auth" });
        setAuthActionError(errorMessage(error));
      }
    } finally {
      if (authRequestControllerRef.current === controller) authRequestControllerRef.current = null;
    }
  }

async function switchToConfiguredChain() {
    setAuthActionError(null);
    try {
      await switchChainAsync({ chainId: runtime.chainId });
    } catch (error) {
      setAuthActionError(errorMessage(error));
    }
  }

async function logoutAndDisconnect() {
    const key = identity;
    const priorSession = authenticated ? currentSession : null;
    setSession(key ? { identity: key, status: "needs-auth" } : null);
    setProjectsRemote(null);
    setReportsRemote(null);
    setDetailRemote(null);
    setAuthActionError(null);
    try {
      if (priorSession?.csrfToken) {
        await apiRequest<{ ok: boolean }>("/api/auth/logout", {
          method: "POST",
          csrfToken: priorSession.csrfToken,
        });
      }
    } catch (error) {
      setAuthActionError(`화면의 비공개 데이터는 지웠지만 서버 로그아웃을 확인하지 못했습니다: ${errorMessage(error)}`);
    } finally {
      try {
        await disconnectAsync();
      } catch (error) {
        setAuthActionError((current) => current ?? errorMessage(error));
      }
    }
  }

async function retrySession() {
    setAuthActionError(null);
    setSession(null);
    setSessionRetry((attempt) => attempt + 1);
  }
return { connectWallet, authenticateWallet, switchToConfiguredChain, logoutAndDisconnect, retrySession };
}
export type AuthActions = ReturnType<typeof createAuthActions>;
