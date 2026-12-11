---
version: alpha
name: Clarity Desk
description: >-
  Focused daylight and obsidian study workspace for college and graduate
  students, pairing geometric-humanist typography, restrained cobalt-indigo
  accents, tonal surface hierarchy, and fluid multi-surface continuity.
---

# Clarity Desk — P2 Finals Launcher Design System

## Overview

Clarity Desk is a high-craft academic study and exam workspace built for college and graduate students in their 20s who live in Linear, ChatGPT, Gemini, Notion, Perplexity, and Apple HIG interfaces. It replaces the legacy burgundy, Georgia serif, and pale sage-gray portal aesthetic with a calm, precision-engineered environment designed for three-hour pharmacology study sessions, rapid active recall, and grounded course chat.

- **Target audience & tone:** Focused, modern, distraction-free, and intellectually serious without institutional or textbook stiffness.
- **Core spatial philosophy:** Let content breathe directly on the canvas whenever possible; reserve bordered cards for discrete interactive modules, question stems, and reusable list items; keep one dominant primary action per task state; unify `/chat` and course `Ask / Tutor` under a shared full-bleed conversational language.
- **Retired patterns:** Zero burgundy (`#7d2138`, `#f7e9ed`, `#f2a7ba`), zero `Georgia` or `Times New Roman` serif headings, zero sage-gray surfaces (`#f4f6f4`, `#eef2f0`, `#141918`), zero box-inside-box containers, and zero repetitive pill clutter.

## Colors

Clarity Desk uses crisp neutral slate surfaces in light mode (`#FAFAFC` canvas, `#FFFFFF` elevated sheet) and true obsidian-graphite surfaces in dark mode (`#0E1015` canvas, `#161922` elevated sheet) paired with a single cobalt-indigo primary interaction family (`#3B5BDB` light / `#4361EE` dark). Deep cyan-teal (`#0D6E7A` light / `#6AD4E2` dark) is reserved strictly for evidence-backed `#page=N` PDF citations and verified source chips. Interactive borders use dedicated high-contrast `--control-line` tokens (`#767E90` light / `#6E778E` dark, achieving >= 3.5:1 UI boundary contrast) rather than faint structural hairlines. All foreground/background pairs meet or exceed WCAG 2.1 AA contrast (`>= 4.5:1` for text, `>= 3.0:1` for non-text UI boundaries). Color never carries semantic meaning alone; status states always pair tint/fill with an icon and explicit text label.

```yaml
colors:
  primary: "#3B5BDB"
  on-primary: "#FFFFFF"
  secondary: "#555B68"
  tertiary: "#0D6E7A"
  error: "#C1293E"
  surface: "#FFFFFF"
  on-surface: "#111318"
  neutral: "#FAFAFC"
  light:
    canvas: "#FAFAFC"
    surface: "#FFFFFF"
    surface-subtle: "#F3F4F8"
    surface-raised: "#EAECEF"
    ink: "#111318"
    muted: "#555B68"
    line: "#E3E6EE"
    line-strong: "#C5CAD6"
    control-line: "#767E90"
    primary: "#3B5BDB"
    on-primary: "#FFFFFF"
    primary-hover: "#2F4BC4"
    primary-ink: "#2B44B8"
    primary-tint: "#EEF2FF"
    primary-line: "#6884EB"
    info: "#0D6E7A"
    info-tint: "#ECFAFC"
    good: "#166E4A"
    good-bg: "#EAF7F0"
    good-fill: "#166E4A"
    on-good-fill: "#FFFFFF"
    caution: "#8A5300"
    caution-bg: "#FEF5E7"
    danger: "#C1293E"
    danger-bg: "#FDECEF"
    danger-fill: "#C1293E"
    on-danger-fill: "#FFFFFF"
    course-phar3: "#3B5BDB"
    course-pk: "#0D7A86"
    course-biotech: "#6D4AFF"
    course-care1: "#AE4714"
    course-php: "#1B7A56"
    course-pda2: "#336699"
  dark:
    canvas: "#0E1015"
    surface: "#161922"
    surface-subtle: "#1D212C"
    surface-raised: "#252A38"
    ink: "#F3F5F9"
    muted: "#9CA3B4"
    line: "#272C3B"
    line-strong: "#3E465C"
    control-line: "#6E778E"
    primary: "#4361EE"
    on-primary: "#FFFFFF"
    primary-hover: "#3651D4"
    primary-ink: "#A5B8FF"
    primary-tint: "#1E2642"
    primary-line: "#6A85F7"
    info: "#6AD4E2"
    info-tint: "#122D33"
    good: "#6EE0A8"
    good-bg: "#132E22"
    good-fill: "#1A7A50"
    on-good-fill: "#FFFFFF"
    caution: "#F5C469"
    caution-bg: "#332510"
    danger: "#FF8FA0"
    danger-bg: "#3A1B22"
    danger-fill: "#C73248"
    on-danger-fill: "#FFFFFF"
    course-phar3: "#8CA5FF"
    course-pk: "#67D6E3"
    course-biotech: "#B5A0FF"
    course-care1: "#F6A67E"
    course-php: "#72DFAF"
    course-pda2: "#8BBCEB"
```

## Typography

All serif headings (`Georgia`) are retired across the entire product, including Home, Course Hubs, and `/chat` empty states. Clarity Desk pairs **Plus Jakarta Sans** for display titles, section headers, and UI controls with **Inter** for dense clinical stems, answer rationales, and streaming chat prose, and **JetBrains Mono** for course codes (`PHAR 7834`), countdown timers, `@skill` triggers, and pharmacokinetic calculations. All numeric metadata, exam timers, question counters, and label badges enforce tabular numerals (`font-feature-settings: "tnum"`). Fluid headings scale cleanly from mobile (`sm`) to desktop (`lg`) while keeping the maximum-to-minimum ratio within 2.5x for 200% browser zoom compliance.

```yaml
typography:
  headline-display:
    fontFamily: Plus Jakarta Sans
    fontSize: 40px
    fontWeight: 700
    lineHeight: 1.08
    letterSpacing: -0.025em
  headline-lg:
    fontFamily: Plus Jakarta Sans
    fontSize: 28px
    fontWeight: 700
    lineHeight: 1.15
    letterSpacing: -0.02em
  headline-md:
    fontFamily: Plus Jakarta Sans
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: -0.015em
  headline-sm:
    fontFamily: Plus Jakarta Sans
    fontSize: 17px
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: -0.01em
  body-lg:
    fontFamily: Inter
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.65
    letterSpacing: 0em
  body-md:
    fontFamily: Inter
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: 0em
  body-sm:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0em
  label-lg:
    fontFamily: Plus Jakarta Sans
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: 0em
    fontFeature: tnum
  label-md:
    fontFamily: Plus Jakarta Sans
    fontSize: 13px
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: 0em
    fontFeature: tnum
  label-sm:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: 0.01em
    fontFeature: tnum
  mono-code:
    fontFamily: JetBrains Mono
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: 0.02em
    fontFeature: tnum
  mono-timer:
    fontFamily: JetBrains Mono
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.1
    letterSpacing: 0em
    fontFeature: tnum
  sm:
    headline-display:
      fontFamily: Plus Jakarta Sans
      fontSize: 30px
      fontWeight: 700
      lineHeight: 1.12
      letterSpacing: -0.02em
    headline-lg:
      fontFamily: Plus Jakarta Sans
      fontSize: 24px
      fontWeight: 700
      lineHeight: 1.18
      letterSpacing: -0.02em
    headline-md:
      fontFamily: Plus Jakarta Sans
      fontSize: 18px
      fontWeight: 600
      lineHeight: 1.25
      letterSpacing: -0.015em
    body-lg:
      fontFamily: Inter
      fontSize: 16px
      fontWeight: 400
      lineHeight: 1.6
      letterSpacing: 0em
  lg:
    headline-display:
      fontFamily: Plus Jakarta Sans
      fontSize: 40px
      fontWeight: 700
      lineHeight: 1.08
      letterSpacing: -0.025em
    headline-lg:
      fontFamily: Plus Jakarta Sans
      fontSize: 28px
      fontWeight: 700
      lineHeight: 1.15
      letterSpacing: -0.02em
    headline-md:
      fontFamily: Plus Jakarta Sans
      fontSize: 20px
      fontWeight: 600
      lineHeight: 1.25
      letterSpacing: -0.015em
    body-lg:
      fontFamily: Inter
      fontSize: 16px
      fontWeight: 400
      lineHeight: 1.65
      letterSpacing: 0em
```

## Layout

Clarity Desk is structured on a 4-point/8-point spatial rhythm inside a centered `76rem` (`1216px`) application frame, with prose and conversational reading width capped at `46rem` (`736px`) for comfortable scanning. Three structural fixes govern all viewports:

1. **Collapse the 4-layer course chrome stack:** On Course Hub pages, the sticky top bar (`56px`) already hosts the `CourseSwitcher` breadcrumb (`P2 Finals / Course ⌄`). Eliminate the redundant `← All courses` row beneath it and compact the course title and primary tab strip into one crisp sub-header band so study tasks sit immediately above the fold on both laptops (`1440×900`) and phones (`390×844`).
2. **Eliminate nested card containers:** Never nest a `.panel` inside another `.panel` (such as `Recent attempts` inside `Quick drills`). Secondary sections beneath an active setup surface render as open, hairline-ruled list ledgers directly on the canvas.
3. **Unbox Ask / Tutor & unify Exam Focus chrome:** Inside Course `Ask / Tutor`, render the conversation workspace edge-to-edge without an outer bordered card wrapper so the thread and floating composer fill the available `dvh` height cleanly, matching `/chat`. In Exam Focus, dock the status bar flush below the focus masthead (`top: 3.5rem`) with zero negative-margin collision, keep the desktop question navigator in a sticky `17.5rem` utility rail, and keep mobile submit and navigation controls safely anchored with `env(safe-area-inset-bottom)` without overlapping question stems.

```yaml
spacing:
  base: 16px
  scale-xs: 4px
  scale-sm: 8px
  scale-md: 16px
  scale-lg: 32px
  scale-xl: 48px
  scale-2xl: 64px
  gutter: 24px
  margin: 32px
  max-width: 1216px
  reading-measure: 736px
  sm:
    columns: 4
    gutter: 16px
    margin: 16px
  lg:
    columns: 12
    gutter: 24px
    margin: 32px
```

## Elevation & Depth

Hierarchy relies on **tonal layering** and crisp `1px` structural hairlines rather than heavy drop shadows or multi-layered outlines:

- **Layer 0 — Canvas (`canvas`):** `#FAFAFC` in light mode, `#0E1015` in dark mode. Assistant prose in `/chat` and `Ask / Tutor`, open ledgers, and page headings sit directly on the canvas with zero card wrappers.
- **Layer 1 — Primary Surface (`surface`):** `#FFFFFF` in light mode, `#161922` in dark mode. Used for interactive setup modules, active exam question panels, course cards, and dialogs, bounded by `1px solid line` (`#E3E6EE` light / `#272C3B` dark) and whisper-soft ambient elevation (`0 1px 2px rgba(17, 19, 24, 0.04), 0 8px 24px -12px rgba(17, 19, 24, 0.08)` in light mode; subtle inset highlight + `0 12px 28px -12px rgba(0, 0, 0, 0.45)` in dark mode).
- **Layer 2 — Recessed & Track Surfaces (`surface-subtle`, `surface-raised`):** `#F3F4F8` / `#EAECEF` in light mode, `#1D212C` / `#252A38` in dark mode. Used for segmented control tracks, hover states, secondary fills, and option hover washes without extra borders.
- **Layer 3 — Floating Composer & Popovers:** Anchored chat composers, command menus, `<dialog>` modals, and `CourseSwitcher` popovers sit on `surface` with `1px solid control-line` (or `line-strong` on translucent bars) and elevated floating shadow (`0 12px 32px -8px rgba(17, 19, 24, 0.14)` light; `0 16px 40px -8px rgba(0, 0, 0, 0.65)` dark). Top navigation and sticky exam bars use translucent `backdrop-filter: blur(14px)` over `canvas`/`surface` at ~88% opacity.

## Shapes

Clarity Desk uses crisp, architectural corner radii that differentiate structural containers from interactive micro-controls. Full-pill (`9999px`) geometry is strictly reserved for avatars, circular send/stop controls, and compact semantic status or `#page=N` citation chips — never for course cards, primary rectangular buttons, or sprawling navigation rows.

```yaml
rounded:
  none: 0px
  sm: 6px
  md: 10px
  lg: 14px
  xl: 18px
  composer: 22px
  full: 9999px
```

## Motion & Micro-interaction

Motion reinforces spatial continuity across screens and confirms direct manipulation without slowing down rapid exam workflows.

- **Cross-document & structural choreography:** Opt into `@view-transition { navigation: auto; }` inside `@media (prefers-reduced-motion: no-preference)` with named transitions on course titles and focus headers so navigating Home -> Course -> Exam Focus feels cohesive despite full-document navigation.
- **Top-layer & panel reveals:** Native `<dialog>` elements and `[popover]` menus animate smoothly via `@starting-style`, `transition-behavior: allow-discrete`, and `overlay` transitions. Tab switches, segmented indicators (`tab-indicator`), and exam feedback panels enter with quiet deceleration (`cubic-bezier(0.2, 0, 0, 1)`) and exit faster (`cubic-bezier(0.3, 0, 1, 1)`).
- **Accessible reduced-motion discipline:** Spatial transforms, view transitions, and keyframe animations are strictly opted-in inside `@media (prefers-reduced-motion: no-preference)`. **Never** use the global `* { transition-duration: 0.01ms !important }` reset, which causes jarring snaps and breaks `transitionend`/`animationend` listeners; subtle opacity and color feedback remains calm and intact.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 140ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
  tab-indicator:
    duration: 180ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
```

## Voice & Content Strategy

- **Tone of voice:** Calm, clinical, and encouraging without cheerleading. Write like a sharp study partner and reference desk: clear, direct, and free of exclamation marks, marketing hype, or filler copy.
- **Capitalization:** Apply sentence case consistently across all headings, navigation tabs, segmented controls, button labels, form labels, and menu items (`Start practice`, `AI exam builder`, `Review queue`, `Study options`). Only official course names, acronyms (`PDF`, `AI`, `PK`), and proper nouns use capitals.
- **Terminology:** Keep one canonical term per concept across the whole product: `Study Chat` for `/chat`, `Ask` / `Tutor` for course-scoped chat, `Premade exam` for faculty practice sets, `AI exam builder` for generated exams, `Quick drills` for targeted calculations/objectives, and `Review queue` for spaced/flagged items. Never mix `Quiz`, `Test`, and `Exam` for the same object.
- **Button and action labels:** Use concise verb-first phrases naming the outcome (`Start V1`, `Resume attempt`, `Generate exam`, `Check answer`, `Explain with Tutor`, `Open PDF`), never vague labels (`OK`, `Submit`, `Go`). Reserve `Submit exam` solely for final grading confirmation.
- **Empty, loading, and error states:** Empty states explain in one sentence what belongs in the view and offer one direct next action (`No missed or flagged items yet — start a premade exam or quick drill to populate your queue.`). Loading states show calm inline status (`Building 15 pharmacology questions…`) rather than bouncing spinners. Error states name what failed and provide the exact recovery action (`AI builder is unavailable right now — switch to Premade exams or retry in a moment.`).
- **Numbers, dates, and units:** Use `tabular-nums` for all timers (`44:12`), counts (`Q 4 / 34`), percentages (`82%`), and page citations (`p. 14`). Format course codes in `JetBrains Mono` (`PHAR 7834`), keep units separated by a space where clinically standard (`50 mg/L`, `12 h`, `45 min`), and format relative dates concisely (`Today`, `2d ago`).

## Components

Every interactive component specifies explicit light and dark variants with verified contrast. Border treatments (`1px solid control-line` on inputs, secondary buttons, segmented tracks, and question choices; `1px solid line` on surface cards; `2px solid primary` focus rings with `2px` offset) and hover/active states are paired directly with the tokens below.

- **Buttons (`button-primary`, `button-secondary`, `button-danger`):** Minimum `44px` interactive height (`40px` compact desktop toolbar controls), `10px` radius (`{rounded.md}`), `label-lg` typography. Never wrap primary task CTAs in full pills.
- **Cards (`card-surface`):** `14px` radius (`{rounded.lg}`), `1px solid line` border, tonal shadow, `24px` desktop / `16px` mobile padding. Never nest inside another bordered card.
- **Inputs (`input-default`):** `44px` minimum height, `10px` radius (`{rounded.md}`), `1px solid control-line` border (`>= 3.5:1` against surface), crisp `2px` primary focus ring.
- **Segmented Controls (`segmented-track`, `segmented-active`):** Recessed `surface-subtle` track (`{rounded.md}`, `4px` padding) with an elevated `surface` active thumb and sliding `tab-indicator` motion.
- **Exam Question Choices (`choice-default`, `choice-selected`, `choice-correct`, `choice-wrong`):** Full-width tactile option tiles (`{rounded.md}`, `14px 16px` padding) with `JetBrains Mono` / `label-md` letter keycaps (`A`–`E`), `1px solid control-line` border in default state, and unmistakable color + icon + text feedback when checked.
- **Status Badges (`badge-good`, `badge-danger`) & Citation Chips (`citation-chip`):** Compact `full`-rounded status indicators using `--good-fill`/`--on-good-fill` and `--danger-fill`/`--on-danger-fill` for high-contrast keycap/status pills, and `info-tint`/`info` for `#page=N` PDF links (`+N more` collapsed when a question cites more than 3 sources).
- **Floating Chat Composer (`composer-pill`):** `22px` radius (`{rounded.composer}`), `1px solid control-line` border, floating shadow, housing the textarea, `+` attachment menu, model/thinking picker, context indicator, and `36px` circular send/stop trigger (`{rounded.full}`).

```yaml
components:
  button-primary-light:
    backgroundColor: "{colors.light.primary}"
    textColor: "{colors.light.on-primary}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  button-primary-hover-light:
    backgroundColor: "{colors.light.primary-hover}"
    textColor: "{colors.light.on-primary}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  button-primary-dark:
    backgroundColor: "{colors.dark.primary}"
    textColor: "{colors.dark.on-primary}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  button-primary-hover-dark:
    backgroundColor: "{colors.dark.primary-hover}"
    textColor: "{colors.dark.on-primary}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  button-secondary-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  button-secondary-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  button-danger-light:
    backgroundColor: "{colors.light.danger-fill}"
    textColor: "{colors.light.on-danger-fill}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  button-danger-dark:
    backgroundColor: "{colors.dark.danger-fill}"
    textColor: "{colors.dark.on-danger-fill}"
    typography: "{typography.label-lg}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  card-surface-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.lg}"
    padding: "{spacing.gutter}"
  card-surface-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.lg}"
    padding: "{spacing.gutter}"
  input-default-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  input-default-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
    height: 44px
  segmented-track-light:
    backgroundColor: "{colors.light.surface-subtle}"
    textColor: "{colors.light.muted}"
    typography: "{typography.label-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-xs}"
  segmented-track-dark:
    backgroundColor: "{colors.dark.surface-subtle}"
    textColor: "{colors.dark.muted}"
    typography: "{typography.label-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-xs}"
  segmented-active-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-sm}"
  segmented-active-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-sm}"
  choice-default-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  choice-default-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  choice-selected-light:
    backgroundColor: "{colors.light.primary-tint}"
    textColor: "{colors.light.primary-ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  choice-selected-dark:
    backgroundColor: "{colors.dark.primary-tint}"
    textColor: "{colors.dark.primary-ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  choice-correct-light:
    backgroundColor: "{colors.light.good-bg}"
    textColor: "{colors.light.good}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  choice-correct-dark:
    backgroundColor: "{colors.dark.good-bg}"
    textColor: "{colors.dark.good}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  choice-wrong-light:
    backgroundColor: "{colors.light.danger-bg}"
    textColor: "{colors.light.danger}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  choice-wrong-dark:
    backgroundColor: "{colors.dark.danger-bg}"
    textColor: "{colors.dark.danger}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: "{spacing.scale-md}"
  badge-good-light:
    backgroundColor: "{colors.light.good-fill}"
    textColor: "{colors.light.on-good-fill}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  badge-good-dark:
    backgroundColor: "{colors.dark.good-fill}"
    textColor: "{colors.dark.on-good-fill}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  badge-danger-light:
    backgroundColor: "{colors.light.danger-fill}"
    textColor: "{colors.light.on-danger-fill}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  badge-danger-dark:
    backgroundColor: "{colors.dark.danger-fill}"
    textColor: "{colors.dark.on-danger-fill}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  citation-chip-light:
    backgroundColor: "{colors.light.info-tint}"
    textColor: "{colors.light.info}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  citation-chip-dark:
    backgroundColor: "{colors.dark.info-tint}"
    textColor: "{colors.dark.info}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  composer-pill-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
    typography: "{typography.body-lg}"
    rounded: "{rounded.composer}"
    padding: "{spacing.scale-md}"
  composer-pill-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.body-lg}"
    rounded: "{rounded.composer}"
    padding: "{spacing.scale-md}"
  page-canvas-default:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-lg}"
  page-canvas-light:
    backgroundColor: "{colors.light.canvas}"
    textColor: "{colors.light.ink}"
    typography: "{typography.body-lg}"
  page-canvas-dark:
    backgroundColor: "{colors.dark.canvas}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.body-lg}"
  nav-hover-light:
    backgroundColor: "{colors.light.surface-raised}"
    textColor: "{colors.light.ink}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-sm}"
  nav-hover-dark:
    backgroundColor: "{colors.dark.surface-raised}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-sm}"
  badge-caution-light:
    backgroundColor: "{colors.light.caution-bg}"
    textColor: "{colors.light.caution}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  badge-caution-dark:
    backgroundColor: "{colors.dark.caution-bg}"
    textColor: "{colors.dark.caution}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
    padding: "{spacing.scale-xs}"
  divider-hairline-light:
    backgroundColor: "{colors.light.line}"
    height: 1px
  divider-hairline-dark:
    backgroundColor: "{colors.dark.line}"
    height: 1px
  divider-strong-light:
    backgroundColor: "{colors.light.line-strong}"
    height: 1px
  divider-strong-dark:
    backgroundColor: "{colors.dark.line-strong}"
    height: 1px
  control-outline-light:
    backgroundColor: "{colors.light.control-line}"
    height: 1px
  control-outline-dark:
    backgroundColor: "{colors.dark.control-line}"
    height: 1px
  focus-ring-light:
    backgroundColor: "{colors.light.primary}"
    height: 2px
  selection-outline-light:
    backgroundColor: "{colors.light.primary-line}"
    height: 1px
  focus-ring-dark:
    backgroundColor: "{colors.dark.primary-line}"
    height: 2px
  course-badge-phar3-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.course-phar3}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-phar3-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.course-phar3}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-pk-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.course-pk}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-pk-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.course-pk}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-biotech-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.course-biotech}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-biotech-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.course-biotech}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-care1-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.course-care1}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-care1-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.course-care1}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-php-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.course-php}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-php-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.course-php}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-pda2-light:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.course-pda2}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
  course-badge-pda2-dark:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.course-pda2}"
    typography: "{typography.mono-code}"
    rounded: "{rounded.sm}"
    padding: "{spacing.scale-xs}"
```

## Do's and Don'ts

- **Do** preserve WCAG AA contrast across every light and dark pairing (`>= 4.5:1` for text, `>= 3.0:1` for interactive borders using `control-line`), and pair every semantic color state with an icon and text label.
- **Do** enforce a single primary cobalt-indigo CTA per task state (e.g., `Start V1` in Premade practice, `Generate exam` in AI builder, `Submit exam` in confirmation).
- **Do** keep `Ask / Tutor` and `/chat` assistant prose unboxed directly on `canvas` within the `736px` (`46rem`) reading measure, anchored by a single elevated `composer-pill`.
- **Do** keep Exam Focus mobile ergonomics unobstructed: keep `Submit exam` visible without opening a collapsed accordion, dock the status bar cleanly below the `56px` header without negative margins, and apply `env(safe-area-inset-bottom)` so sticky controls never cover answer choices.
- **Do** group dense `Performance by objective` rows by topic and collapse excess `#page=N` citation chips behind a `+N more sources` disclosure when more than three sources apply.
- **Don't** reintroduce burgundy (`#7d2138`), pastel pink dark accents (`#f2a7ba`), Georgia serif headings, or sage/olive-tinted neutral surfaces (`#f4f6f4`, `#141918`).
- **Don't** nest bordered cards inside bordered cards or wrap full-width layouts inside extra decorative containers.
- **Don't** apply `9999px` pill radii to primary buttons, course cards, or filter rows when `10px` (`{rounded.md}`) creates cleaner hierarchy; reserve `full` for avatars, circular send buttons, and compact status/citation chips.
- **Don't** add `* { transition-duration: 0.01ms !important }` in reduced-motion media queries; opt spatial transforms and view transitions into `@media (prefers-reduced-motion: no-preference)` instead.
