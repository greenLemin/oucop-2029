"use client";

import { useCallback, useRef } from "react";
import type { KeyboardEvent } from "react";

export function nextRovingRadioIndex(
  currentIndex: number,
  count: number,
  key: string,
): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
    case "ArrowRight":
      return (currentIndex + 1) % count;
    case "ArrowUp":
    case "ArrowLeft":
      return (currentIndex - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

export function useRovingRadioGroup<T extends string>({
  values,
  value,
  onChange,
}: {
  values: readonly T[];
  value: T | undefined;
  onChange: (nextValue: T) => void;
}) {
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = value !== undefined ? values.indexOf(value) : -1;
  const activeIndex = selectedIndex >= 0 ? selectedIndex : 0;

  const getRadioProps = useCallback(
    (index: number) => ({
      ref: (el: HTMLButtonElement | null) => {
        itemRefs.current[index] = el;
      },
      tabIndex: index === activeIndex ? 0 : -1,
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        const nextIndex = nextRovingRadioIndex(index, values.length, event.key);
        if (nextIndex === null) return;
        event.preventDefault();
        const nextValue = values[nextIndex];
        if (nextValue !== undefined) {
          onChange(nextValue);
        }
        itemRefs.current[nextIndex]?.focus();
      },
    }),
    [activeIndex, onChange, values],
  );

  return { activeIndex, getRadioProps };
}
