"use client";

import { useId, type SelectHTMLAttributes } from "react";
import { Icon } from "./icons";

export type SelectOption = {
  label: string;
  value: string;
  disabled?: boolean;
};

export type SelectProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, "id"> & {
  id?: string;
  label: string;
  options: readonly SelectOption[];
  hint?: string;
  error?: string;
  placeholder?: string;
  visuallyHiddenLabel?: boolean;
};

export function Select({
  id: providedId,
  label,
  options,
  hint,
  error,
  placeholder,
  visuallyHiddenLabel = false,
  className = "",
  ...props
}: SelectProps) {
  const generatedId = useId();
  const id = providedId ?? generatedId;
  const messageId = `${id}-message`;
  const message = error ?? hint;

  return (
    <div className="bl-field">
      <label className={`bl-field__label${visuallyHiddenLabel ? " bl-field__label--visually-hidden" : ""}`} htmlFor={id}>
        {label}
      </label>
      <div className={`bl-select-frame${error ? " bl-input-frame--error" : ""}`}>
        <select
          aria-describedby={message ? messageId : undefined}
          aria-invalid={error ? true : undefined}
          className={`bl-select${className ? ` ${className}` : ""}`}
          id={id}
          {...props}
        >
          {placeholder !== undefined ? (
            <option value="" disabled>
              {placeholder}
            </option>
          ) : null}
          {options.map((option) => (
            <option disabled={option.disabled} key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <Icon className="bl-select-frame__icon" name="chevron" size={18} />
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
