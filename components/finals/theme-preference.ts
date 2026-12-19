export const themeStorageKey = "p2-finals-appearance";

export type ThemePreference = "system" | "light" | "dark";

export function themePreference(
  value: string | null | undefined,
): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

export const themeBootstrap = `(function(){var theme="system";try{var saved=localStorage.getItem("${themeStorageKey}");if(saved==="light"||saved==="dark")theme=saved;}catch{}document.documentElement.dataset.theme=theme;var meta=document.querySelector('meta[name="color-scheme"]');if(meta)meta.content=theme==="system"?"light dark":theme;})();`;
