"use client";

import { useEffect, useSyncExternalStore } from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { useAnchoredMenu } from "./popover";
import { themePreference, themeStorageKey, type ThemePreference } from "./theme-preference";

const changeEvent = "p2-appearance-change";

function applyPreference(preference: ThemePreference) {
  document.documentElement.dataset.theme = preference;
  document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.setAttribute(
    "content", preference === "system" ? "light dark" : preference,
  );
  window.dispatchEvent(new Event(changeEvent));
}

function subscribe(onChange: () => void) {
  window.addEventListener(changeEvent, onChange);
  return () => window.removeEventListener(changeEvent, onChange);
}

function currentPreference() {
  return themePreference(document.documentElement.dataset.theme);
}

function subscribeOsDark(onChange: () => void) {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function currentOsDark() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function AppearanceSync() {
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== themeStorageKey && event.key !== null) return;
      try {
        if (event.storageArea !== window.localStorage) return;
      } catch { return; }
      applyPreference(themePreference(event.newValue));
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return null;
}

export function AppearanceControl({
  placement = "bottom",
  align = "end",
  variant = "icon",
}: {
  placement?: "top" | "bottom";
  align?: "start" | "end";
  variant?: "icon" | "sidebar";
}) {
  const preference = useSyncExternalStore<ThemePreference | null>(subscribe, currentPreference, () => null);
  const osDark = useSyncExternalStore(subscribeOsDark, currentOsDark, () => false);
  const { id, triggerRef, popoverRef, open, close } = useAnchoredMenu(placement, align);

  function choose(next: ThemePreference) {
    applyPreference(next);
    try {
      if (next === "system") window.localStorage.removeItem(themeStorageKey);
      else window.localStorage.setItem(themeStorageKey, next);
    } catch {
      // Keep the current page usable when browser storage is unavailable.
    }
    close();
  }

  const resolvedDark = preference === "dark" || (preference === "system" && osDark);
  const TriggerIcon = preference === null ? Sun : resolvedDark ? Moon : Sun;
  const activeLabel = preference === "dark" ? "Dark" : preference === "light" ? "Light" : "System";

  const options: { value: ThemePreference; label: string; hint?: string; icon: typeof Sun }[] = [
    { value: "system", label: "System", hint: osDark ? "Dark" : "Light", icon: Monitor },
    { value: "light", label: "Light", icon: Sun },
    { value: "dark", label: "Dark", icon: Moon },
  ];

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button.app-popover-item:not(:disabled)"),
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (index + 1 + items.length) % items.length
            : (index - 1 + items.length) % items.length;
    items[nextIndex]?.focus();
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={variant === "sidebar" ? "theme-sidebar-row" : "theme-trigger"}
        popoverTarget={id}
        aria-expanded={open}
        aria-label={variant === "sidebar" ? `Appearance: ${activeLabel}` : "Appearance"}
        title="Appearance"
        disabled={preference === null}
      >
        <TriggerIcon size={variant === "sidebar" ? 15 : 18} aria-hidden="true" />
        {variant === "sidebar" && (
          <>
            <span>Appearance</span>
            <span className="theme-sidebar-hint">{activeLabel}</span>
          </>
        )}
      </button>

      <div
        ref={popoverRef}
        id={id}
        popover="auto"
        role="group"
        className="app-popover app-popover-menu"
        data-placement={placement}
        data-align={align}
        aria-label="Theme preference"
        onKeyDown={onMenuKeyDown}
      >
        {options.map(({ value, label, hint, icon: Icon }) => {
          const selected = preference === value;
          return (
            <button
              key={value}
              type="button"
              className={"app-popover-item" + (selected ? " is-active" : "")}
              aria-pressed={selected}
              onClick={() => choose(value)}
            >
              <Icon size={16} aria-hidden="true" />
              <span className="app-popover-item-main">
                <strong>{label}</strong>
                {hint && <small>Currently {hint.toLowerCase()}</small>}
              </span>
              {selected && <Check size={15} className="app-popover-check" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </>
  );
}
