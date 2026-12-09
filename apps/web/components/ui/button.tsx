import type { ButtonHTMLAttributes } from "react";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "neutral" | "quiet";
  size?: "compact" | "standard" | "large";
};

export function Button({
  variant = "neutral",
  size = "standard",
  className = "",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      className={`bl-button bl-button--${variant} bl-button--${size}${className ? ` ${className}` : ""}`}
      type={type}
      {...props}
    />
  );
}
