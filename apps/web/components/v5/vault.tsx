"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";

type VaultProps = {
  label: string;
  mini?: boolean;
  className?: string;
  children?: ReactNode;
};

export function Vault({ label, mini = false, className = "", children }: VaultProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [webglUnavailable, setWebglUnavailable] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    let unmounted = false;
    let dispose: (() => void) | null = null;
    import("./vault-scene")
      .then(({ mountVaultScene }) => {
        if (unmounted) return;
        dispose = mountVaultScene(host, canvas, { mini });
      })
      .catch(() => {
        if (!unmounted) setWebglUnavailable(true);
      });
    return () => {
      unmounted = true;
      dispose?.();
    };
  }, [mini]);

  return (
    <div className={`vault${mini ? " mini" : ""}${className ? ` ${className}` : ""}`} ref={hostRef}>
      {webglUnavailable ? (
        // eslint-disable-next-line @next/next/no-img-element -- static fallback for a client-only canvas; next/image adds nothing here
        <img alt={label} src="/vault-fallback.jpg" />
      ) : (
        <canvas aria-label={label} ref={canvasRef} role="img" />
      )}
      {children}
    </div>
  );
}
