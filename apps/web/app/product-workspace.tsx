"use client";

import { useLayoutEffect, useRef } from "react";
import { useConnection } from "wagmi";

import { useWorkspaceModel } from "./product-workspace/use-workspace-model";
import { V5Nav } from "./product-workspace/v5-nav";
import { HeroScreen } from "./product-workspace/hero-screen";
import { InboxScreen } from "./product-workspace/inbox-screen";

export function ProductWorkspace() {
  const connection = useConnection();
  const identity = connection.address && connection.chainId !== undefined
    ? `${connection.address.toLowerCase()}:${connection.chainId}`
    : null;
  const identityRef = useRef<string | null>(identity);
  useLayoutEffect(() => {
    identityRef.current = identity;
  }, [identity]);
  return <ProductWorkspaceIdentity identityRef={identityRef} key={identity ?? "disconnected"} />;
}

function ProductWorkspaceIdentity({ identityRef }: { identityRef: { current: string | null } }) {
  const model = useWorkspaceModel(identityRef);
  const { authActionError, authStatus } = model;
  return (
    <div className="v5 bl-ui">
      <V5Nav model={model} />
      {authStatus === "ready" ? <InboxScreen model={model} /> : <HeroScreen model={model} />}
      {authActionError && authStatus === "ready" ? (
        <p aria-live="assertive" className="toast" role="alert">
          {authActionError}
        </p>
      ) : null}
    </div>
  );
}
