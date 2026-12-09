"use client";

import { useId, type InputHTMLAttributes, type ReactNode } from "react";

export type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "id"> & {
  id?: string;
  label: string;
  hint?: string;
  error?: string;
  leading?: ReactNode;
  visuallyHiddenLabel?: boolean;
};

export function Input({
  id: providedId,
  label,
  hint,
  error,
  leading,
  visuallyHiddenLabel = false,
  className = "",
  ...props
}: InputProps) {
  const generatedId = useId();
  const id = providedId ?? generatedId;
  const messageId = `${id}-message`;
  const message = error ?? hint;

  return (
    <div className="bl-field">
      <label className={`bl-field__label${visuallyHiddenLabel ? " bl-field__label--visually-hidden" : ""}`} htmlFor={id}>
        {label}
      </label>
      <div className={`bl-input-frame${error ? " bl-input-frame--error" : ""}`}>
        {leading ? <span className="bl-input-frame__leading">{leading}</span> : null}
        <input
          aria-describedby={message ? messageId : undefined}
          aria-invalid={error ? true : undefined}
          className={`bl-input${leading ? " bl-input--leading" : ""}${className ? ` ${className}` : ""}`}
          id={id}
          {...props}
        />
      </div>
      {message ? (
        <p
          className={`bl-field__message${error ? " bl-field__message--error" : ""}`}
          id={messageId}
        >
          {message}
        </p>
      ) : null}
    </div>
  );
}
