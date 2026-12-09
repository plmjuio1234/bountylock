import type { ReactNode } from "react";

export type JoinedGroupProps = {
  label: string;
  children: ReactNode;
  className?: string;
};

export function JoinedGroup({ label, children, className = "" }: JoinedGroupProps) {
  return (
    <div
      aria-label={label}
      className={`bl-joined-group${className ? ` ${className}` : ""}`}
      role="group"
    >
      {children}
    </div>
  );
}
