import type { SVGProps } from "react";
import { bountyLockIcons, type BountyLockIconName } from "./icon-set";

export function Icon({
  name,
  size = 20,
  decorative = true,
  className = "",
  ...props
}: SVGProps<SVGSVGElement> & {
  name: BountyLockIconName;
  size?: number;
  decorative?: boolean;
}) {
  const Component = bountyLockIcons[name];
  return (
    <Component
      aria-hidden={decorative || undefined}
      className={`bl-icon${className ? ` ${className}` : ""}`}
      data-bl-icon-size={size}
      focusable="false"
      size={size}
      strokeWidth={2}
      {...props}
    />
  );
}

export type { BountyLockIconName } from "./icon-set";
