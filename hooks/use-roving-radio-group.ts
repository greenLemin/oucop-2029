"use client";

import { useCallback, useRef } from "react";

export function useRovingRadioGroup<T extends string>({
  values,
  selectedValue,
  onSelect,
}: {
  values: readonly T[];
  selectedValue: T | undefined;
  onSelect: (value: T) => void;
}) {
  const itemRefs = useRef<Map<T, HTMLButtonElement | null>>(new Map());

  const activeValue =
    selectedValue !== undefined && values.includes(selectedValue)
      ? selectedValue
      : values[0];

  const getItemProps = useCallback(
    (value: T) => {
      const isSelected = value === selectedValue;
      const isTabStop = value === activeValue;
      return {
        ref: (el: HTMLButtonElement | null) => {
          if (el) itemRefs.current.set(value, el);
          else itemRefs.current.delete(value);
        },
        role: "radio" as const,
        "aria-checked": isSelected,
        tabIndex: isTabStop ? 0 : -1,
        onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
          if (
            event.key !== "ArrowDown" &&
            event.key !== "ArrowRight" &&
            event.key !== "ArrowUp" &&
            event.key !== "ArrowLeft" &&
            event.key !== "Home" &&
            event.key !== "End"
          ) {
            return;
          }
          if (values.length === 0) return;
          event.preventDefault();
          const currentIndex = values.indexOf(value);
          const nextIndex =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? values.length - 1
                : event.key === "ArrowDown" || event.key === "ArrowRight"
                  ? (currentIndex + 1) % values.length
                  : (currentIndex - 1 + values.length) % values.length;
          const nextValue = values[nextIndex];
          if (nextValue === undefined) return;
          onSelect(nextValue);
          itemRefs.current.get(nextValue)?.focus({ preventScroll: true });
        },
      };
    },
    [activeValue, onSelect, selectedValue, values],
  );

  return { getItemProps };
}
