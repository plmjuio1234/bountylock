import type { ReactNode } from "react";

export type SectionHeadingProps = {
  title: string;
  id?: string;
  description?: ReactNode;
  aside?: ReactNode;
  className?: string;
};

export function SectionHeading({
  title,
  id,
  description,
  aside,
  className = "",
}: SectionHeadingProps) {
  return (
    <div className={`bl-section-heading${className ? ` ${className}` : ""}`}>
      <div className="bl-section-heading__copy">
        <h2 id={id}>{title}</h2>
        {description ? <div className="bl-section-heading__description">{description}</div> : null}
      </div>
      {aside ? <div className="bl-section-heading__aside">{aside}</div> : null}
    </div>
  );
}
