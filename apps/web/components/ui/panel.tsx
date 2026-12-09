import type { ReactNode } from "react";

export type PanelProps = {
  title?: string;
  eyebrow?: string;
  aside?: ReactNode;
  footer?: ReactNode;
  variant?: "standard" | "reserve";
  children: ReactNode;
  className?: string;
};

export function Panel({
  title,
  eyebrow,
  aside,
  footer,
  variant = "standard",
  children,
  className = "",
}: PanelProps) {
  return (
    <section
      aria-label={title ? undefined : eyebrow}
      className={`bl-panel bl-panel--${variant}${className ? ` ${className}` : ""}`}
    >
      {title || eyebrow || aside ? (
        <header className="bl-panel__header">
          <div>
            {eyebrow ? <p className="bl-eyebrow">{eyebrow}</p> : null}
            {title ? <h2 className="bl-panel__title">{title}</h2> : null}
          </div>
          {aside}
        </header>
      ) : null}
      <div className="bl-panel__body">{children}</div>
      {footer ? <footer className="bl-panel__footer">{footer}</footer> : null}
    </section>
  );
}
