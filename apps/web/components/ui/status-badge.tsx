import { Icon, type BountyLockIconName } from "./icons";

export type StatusKind = "received" | "pending" | "approved" | "rejected";

const statusIcons: Record<StatusKind, BountyLockIconName> = {
  approved: "approved",
  pending: "pending",
  received: "inbox",
  rejected: "rejected",
};

export function StatusBadge({
  kind,
  children,
}: {
  kind: StatusKind;
  children: string;
}) {
  return (
    <span className={`bl-status bl-status--${kind}`} data-status={kind}>
      <Icon name={statusIcons[kind]} size={16} />
      <span>{children}</span>
    </span>
  );
}
