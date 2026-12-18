import type { ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

/**
 * Visually hides disambiguating text while keeping it in the accessibility tree
 * using the shared `.sr-only` utility from `app/globals.css`.
 *
 * Prefer appending `<SrOnly>` after visible control text rather than replacing
 * the accessible name with `aria-label`, so controls satisfy WCAG 2.2 SC 2.5.3
 * (Label in Name) and Technique G208.
 */
export function SrOnly({ className, ...props }: ComponentPropsWithoutRef<"span">) {
  return <span className={cn("sr-only", className)} {...props} />;
}
