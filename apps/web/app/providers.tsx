"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { WagmiProvider } from "wagmi";
import { Button, Panel } from "../components/ui";
import { createWagmiConfig, type RuntimeConfig } from "../lib/wagmi";

const RuntimeConfigContext = createContext<RuntimeConfig | null>(null);

export function useRuntimeConfig() {
  const value = useContext(RuntimeConfigContext);
  if (!value) throw new Error("Runtime configuration is not ready.");
  return value;
}

function parseRuntimeConfig(value: unknown): RuntimeConfig {
  if (!value || typeof value !== "object") throw new Error("응답 형식이 올바르지 않습니다.");
  const candidate = value as Partial<RuntimeConfig>;
  if (
    !Number.isSafeInteger(candidate.chainId) ||
    !candidate.rpcUrl ||
    !/^https?:\/\//.test(candidate.rpcUrl) ||
    !candidate.bountyLockAddress ||
    !candidate.token?.address ||
    !candidate.token.symbol ||
    !Number.isInteger(candidate.token.decimals) ||
    candidate.token.decimals < 0 ||
    candidate.token.decimals > 255
  ) {
    throw new Error("필수 체인 또는 토큰 정보가 없습니다.");
  }
  return candidate as RuntimeConfig;
}

export function Providers({ children }: Readonly<{ children: ReactNode }>) {
  const [queryClient] = useState(() => new QueryClient());
  const [runtime, setRuntime] = useState<RuntimeConfig | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/runtime-config", {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        const body: unknown = await response.json();
        if (!response.ok) {
          const message =
            body && typeof body === "object" && "error" in body && typeof body.error === "string"
              ? body.error
              : "체인 설정을 불러오지 못했습니다.";
          throw new Error(message);
        }
        return parseRuntimeConfig(body);
      })
      .then((value) => {
        setRuntime(value);
        setRuntimeError(null);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const diagnostic = error instanceof Error ? error.message : "체인 설정을 불러오지 못했습니다.";
          if (process.env.NODE_ENV === "development") {
            console.error("[BountyLock runtime diagnostics]", error);
          }
          setRuntimeError(diagnostic);
        }
      });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    if (process.env.NODE_ENV === "development") {
      void import("react-grab");
      void import("react-scan").then(({ scan }) => scan({ enabled: true }));
    }
  }, []);

  const wagmiConfig = useMemo(() => (runtime ? createWagmiConfig(runtime) : null), [runtime]);

  if (!wagmiConfig || !runtime) {
    return (
      <main className="v5 bl-ui boot">
        <Panel eyebrow="BOUNTYLOCK" title={runtimeError ? "연결 설정을 확인할 수 없습니다" : "연결 설정 확인 중"}>
          {runtimeError ? (
            <>
              <p role="alert">
                프로젝트 연결 정보를 불러오지 못했습니다. 로컬 체인 연결을 확인한 뒤 다시 시도해 주세요.
              </p>
              {process.env.NODE_ENV === "development" ? (
                <details className="bl-product__runtime-diagnostics">
                  <summary>개발 전용 진단</summary>
                  <pre>{runtimeError}</pre>
                </details>
              ) : null}
              <Button
                onClick={() => {
                  setRuntimeError(null);
                  setAttempt((current) => current + 1);
                }}
                variant="primary"
              >
                다시 확인
              </Button>
            </>
          ) : (
            <p aria-live="polite" role="status">
              로컬 체인과 토큰 정보를 불러오는 중입니다.
            </p>
          )}
        </Panel>
      </main>
    );
  }

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RuntimeConfigContext.Provider value={runtime}>{children}</RuntimeConfigContext.Provider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
