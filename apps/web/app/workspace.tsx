"use client";

import { useQuery } from "@tanstack/react-query";
import { useAccount, useConnect, useDisconnect } from "wagmi";

type ServiceStatus = {
  ok: boolean;
  detail: string;
};

type HealthResponse = {
  status: "ok" | "error";
  services: {
    database: ServiceStatus;
    localChain: ServiceStatus & { chainId?: string };
  };
};

const initialHealth: HealthResponse = {
  status: "error",
  services: {
    database: { ok: false, detail: "Waiting for the first check." },
    localChain: { ok: false, detail: "Waiting for the first check." },
  },
};

async function requestHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch("/api/health", { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`서비스 상태를 불러오지 못했습니다 (${response.status}).`);
  }
  return (await response.json()) as HealthResponse;
}

export function Workspace() {
  const healthQuery = useQuery({
    queryKey: ["development-health"],
    queryFn: ({ signal }) => requestHealth(signal),
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const health = healthQuery.data ?? initialHealth;
  const checking = healthQuery.isFetching;
  const healthError = !checking && healthQuery.isError
    ? "서비스 상태를 불러오지 못했습니다. 로컬 연결을 확인한 뒤 다시 시도해 주세요."
    : "";
  const wallet = useDevelopmentWallet();

  return (
    <div className="workspace-grid">
      <section className="panel service-panel" aria-labelledby="services-title">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">01 / SERVICES</p>
            <h2 id="services-title">Local connections</h2>
          </div>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => void healthQuery.refetch()}
            disabled={checking}
          >
            {checking ? "Checking…" : "Refresh"}
          </button>
        </div>

        <div className="service-list" aria-busy={checking}>
          <ServiceRow
            label="PostgreSQL"
            value={health.services.database.detail}
            ok={health.services.database.ok}
            loading={checking}
          />
          <ServiceRow
            label="Anvil RPC"
            value={health.services.localChain.detail}
            ok={health.services.localChain.ok}
            loading={checking}
          />
        </div>
        <p className="inline-message" role="status">
          {healthError || (health.status === "ok" && !checking ? "All local services are ready." : "")}
        </p>
        <code className="endpoint">GET /api/health</code>
      </section>

      <DevelopmentWallet wallet={wallet} />
    </div>
  );
}

function ServiceRow({
  label,
  value,
  ok,
  loading,
}: {
  label: string;
  value: string;
  ok: boolean;
  loading: boolean;
}) {
  const state = loading ? "Checking" : ok ? "Ready" : "Unavailable";

  return (
    <div className="service-row">
      <div className="service-name">
        <span className="status-mark" data-state={loading ? "loading" : ok ? "ready" : "error"} aria-hidden="true" />
        <strong>{label}</strong>
      </div>
      <span className="service-detail">{loading ? "Checking…" : value}</span>
      <span className="service-state">{state}</span>
    </div>
  );
}

function useDevelopmentWallet() {
const { address, chainId, isConnected } = useAccount();
const { connect, connectors, isPending, error: connectError } = useConnect();
const { disconnect } = useDisconnect();
const injectedConnector = connectors.find((connector) => connector.type === "injected");
const shortAddress = address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "";
return { address, chainId, isConnected, connect, connectors, isPending, connectError, disconnect, injectedConnector, shortAddress };
}

function DevelopmentWallet({ wallet }: { wallet: ReturnType<typeof useDevelopmentWallet> }) {
const { address, chainId, isConnected, connect, isPending, connectError, disconnect, injectedConnector, shortAddress } = wallet;
return (<section className="panel wallet-panel" aria-labelledby="wallet-title">
        <p className="eyebrow">02 / WALLET</p>
        <h2 id="wallet-title">Injected wallet</h2>
        <p className="wallet-copy">Connect a browser wallet configured for the local Anvil chain.</p>

        {isConnected ? (
          <div className="wallet-connected">
            <p className="connected-label">CONNECTED · CHAIN {chainId}</p>
            <code>{address}</code>
            <button type="button" className="button button-primary" onClick={() => disconnect()}>
              Disconnect
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="button button-primary connect-button"
            onClick={() => injectedConnector && connect({ connector: injectedConnector })}
            disabled={isPending || !injectedConnector}
          >
            {isPending ? "Connecting…" : "Connect wallet"}
          </button>
        )}

        <p className="inline-message" role="status">
          {connectError
            ? connectError.message
            : isConnected
              ? `Connected as ${shortAddress}`
              : !injectedConnector
                ? "No injected wallet detected."
                : ""}
        </p>
      </section>);
}
