"use client";

import { useEffect, useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface IndicatorState {
  ready: boolean;
  animate: boolean;
  style?: CSSProperties;
}

export function useTabIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeKey: string | number | boolean,
) {
  const [indicator, setIndicator] = useState<IndicatorState>({
    ready: false,
    animate: false,
  });

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let rafId: number | null = null;
    let cancelled = false;

    const measure = (enableAnimation: boolean) => {
      if (cancelled) return;
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(":scope > button"));
      if (buttons.length < 2) {
        setIndicator({ ready: false, animate: false });
        return;
      }

      // Fall back to static active background when buttons wrap onto multiple rows.
      const firstTop = buttons[0].offsetTop;
      const isWrapped = buttons.some((button) => Math.abs(button.offsetTop - firstTop) > 4);
      if (isWrapped) {
        setIndicator({ ready: false, animate: false });
        return;
      }

      const active = container.querySelector<HTMLButtonElement>(
        ':scope > button[aria-current="true"], :scope > button[aria-current="page"], :scope > button[aria-pressed="true"]',
      );
      if (!active || active.offsetWidth === 0 || active.offsetHeight === 0) {
        setIndicator({ ready: false, animate: false });
        return;
      }

      const left = active.offsetLeft;
      const top = active.offsetTop;
      const width = active.offsetWidth;
      const height = active.offsetHeight;

      setIndicator((prev) => ({
        ready: true,
        animate: enableAnimation ? true : prev.animate,
        style: {
          width: `${width}px`,
          height: `${height}px`,
          transform: `translate3d(${left}px, ${top}px, 0)`,
        },
      }));

      if (!enableAnimation) {
        rafId = window.requestAnimationFrame(() => {
          if (cancelled) return;
          setIndicator((prev) => (prev.ready && !prev.animate ? { ...prev, animate: true } : prev));
        });
      }
    };

    measure(false);

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => measure(false))
        : null;
    observer?.observe(container);

    const fonts = document.fonts;
    fonts?.ready.then(() => measure(false)).catch(() => {});

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, [containerRef, activeKey]);

  return indicator;
}
