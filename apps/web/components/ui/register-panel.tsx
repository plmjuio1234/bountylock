import { useId, type ReactNode } from "react";

export function RegisterPanel({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const titleId = useId();

  return (
    <section aria-labelledby={titleId} className="bl-register">
      <header className="bl-register__header">
        <p className="bl-eyebrow">PROJECT REGISTRATION</p>
        <h2 className="bl-register__title" id={titleId}>
          {title}
        </h2>
        <p className="bl-register__description">{description}</p>
      </header>
      <div className="bl-register__body">{children}</div>
      {footer ? <footer className="bl-register__footer">{footer}</footer> : null}
    </section>
  );
}
