"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";

export type TabItem = {
  value: string;
  label: string;
  count?: number;
  disabled?: boolean;
  panel: React.ReactNode;
};

export type TabsProps = {
  items: readonly TabItem[];
  defaultValue?: string;
  value?: string;
  onValueChange?: (value: string) => void;
  label: string;
};

export function Tabs({ items, defaultValue, value, onValueChange, label }: TabsProps) {
  const generatedId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const firstEnabled = items.find((item) => !item.disabled)?.value;
  const [internalValue, setInternalValue] = useState(defaultValue ?? firstEnabled);
  const selectedValue = value ?? internalValue;
  const selectedIndex = items.findIndex((item) => item.value === selectedValue);
  const selected = items[selectedIndex];

  function select(index: number) {
    const item = items[index];
    if (!item || item.disabled) return;
    if (value === undefined) setInternalValue(item.value);
    onValueChange?.(item.value);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const enabled = items
      .map((item, itemIndex) => (item.disabled ? -1 : itemIndex))
      .filter((itemIndex) => itemIndex >= 0);
    if (!enabled.length) return;

    let nextIndex: number | undefined;
    if (event.key === "Home") nextIndex = enabled[0];
    if (event.key === "End") nextIndex = enabled.at(-1);
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const currentPosition = enabled.indexOf(index);
      const direction = event.key === "ArrowRight" ? 1 : -1;
      nextIndex = enabled[(currentPosition + direction + enabled.length) % enabled.length];
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    select(nextIndex);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <div className="bl-tabs">
      <div aria-label={label} className="bl-tabs__list" role="tablist">
        {items.map((item, index) => {
          const active = item.value === selectedValue;
          const tabId = `${generatedId}-tab-${index}`;
          const panelId = `${generatedId}-panel-${index}`;
          return (
            <button
              aria-label={item.count === undefined ? item.label : `${item.label} ${item.count}`}
              aria-controls={panelId}
              aria-selected={active}
              className={`bl-tab${active ? " bl-tab--selected" : ""}`}
              disabled={item.disabled}
              id={tabId}
              key={item.value}
              onClick={() => select(index)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              role="tab"
              tabIndex={active ? 0 : -1}
              type="button"
            >
              <span>{item.label}</span>
              {item.count !== undefined ? (
                <span aria-hidden="true" className="bl-tab__count">
                  {item.count}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {selected ? (
        <div
          aria-labelledby={`${generatedId}-tab-${selectedIndex}`}
          className="bl-tabs__panel"
          id={`${generatedId}-panel-${selectedIndex}`}
          role="tabpanel"
          tabIndex={0}
        >
          {selected.panel}
        </div>
      ) : null}
    </div>
  );
}
