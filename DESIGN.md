---
version: alpha
name: Clarity Desk
description: >-
  A study workspace with warm white surfaces in light mode, neutral
  charcoal in dark mode, and quiet accents for selected actions.
---

# Clarity Desk — P2 Finals Launcher Design System

## Overview

The launcher shows the five active courses as clothbound books. The shelf uses five columns on desktop, three on tablet and two on phones. Each cover is one course link with an accessible text label. Beneath each cover, show exam and PDF counts with a menu for direct access to study tools. List view adds course codes and objective counts and remains available if the art cannot load.

Show the most recent unfinished, unexpired exam above the books using account progress for signed-in students and browser storage for guests. Keep Study Chat and question maintenance limited to the owner. Use the same covers in course headings, the switcher and tutoring.

Group practice and mock versions separately. Show the selected version’s question breakdown and PDF links once. The start button names both the exam type and version.

## Student workflow

- Keep the illustrated shelf as the course picker. A compact continue panel shows the current session and a separate link opens the latest submitted result. Sign-in establishes identity. Only confirmed saves and imports establish sync status.
- Keep Practice, Review, Tutor and Materials in the same order. Keep AI exams and question-specific Tutor links in the course. Restrict Study Chat and maintenance to the owner.
- Show the selected booklet, its matching PDFs, feedback timing and one timer selector. Place Start directly after the settings, in the right column on wide screens and in the document flow on phones. Mark saved and completed versions and open the matching attempt from the selected version.
- Show Queue, History and Objectives before review content. Group objectives by lecture and distinguish coverage from accuracy. Historical results retain their original questions even when the final scope changes.
- After grading, show points, percentage and separate correct, incorrect and unanswered counts. Missed includes unanswered. Incorrect includes only questions with a response. Offer jumps to unanswered, partial and flagged questions before submission. Keep filter controls visible above the navigator and give the focused question enough space below sticky controls.
- Use a 44px minimum target for frequent actions. Honor reduced motion and system contrast. Keep focus order aligned with the current task, including return links from results and visible labels on mobile.

## Colors

Light mode uses dark teal actions on warm white. Dark mode uses muted blue actions on neutral charcoal. Reserve green in dark mode for success, correct answers, and sync status. Pair color with text or a check mark for selection and feedback. The theme values in `app/globals.css` also cover browsers without `light-dark()` support.

```yaml
colors:
  primary: "#235B56"
  on-primary: "#FFFFFF"
  secondary: "#596664"
  tertiary: "#0D6E7A"
  error: "#C1293E"
  surface: "#FFFFFF"
  on-surface: "#1C302F"
  neutral: "#F8F9F7"
  light:
    canvas: "#F8F9F7"
    surface: "#FFFFFF"
    surface-subtle: "#EFF2EF"
    surface-raised: "#E5EBE7"
    ink: "#1C302F"
    muted: "#596664"
    line: "#DFE5E1"
    line-strong: "#C5D0CA"
    control-line: "#7C8984"
    primary: "#235B56"
    on-primary: "#FFFFFF"
    primary-hover: "#174844"
    primary-ink: "#215A55"
    primary-tint: "#E8F3EF"
    primary-line: "#477D72"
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
    course-phar3: "#235B56"
    course-pk: "#466A91"
    course-biotech: "#73608D"
    course-care1: "#A46143"
    course-php: "#1B7A56"
    course-pda2: "#69783F"
  dark:
    canvas: "#141517"
    surface: "#1D1E21"
    surface-subtle: "#26282C"
    surface-raised: "#313338"
    ink: "#F1F2F5"
    muted: "#B2B6C0"
    line: "#33353B"
    line-strong: "#50545D"
    control-line: "#808691"
    primary: "#506591"
    on-primary: "#FFFFFF"
    primary-hover: "#5A709C"
    primary-ink: "#B7CBF4"
    primary-tint: "#28344B"
    primary-line: "#8CA9E2"
    info: "#B5CBEE"
    info-tint: "#242F41"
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
    course-phar3: "#ABC3F2"
    course-pk: "#9BC6DA"
    course-biotech: "#C0ACDF"
    course-care1: "#E2A68C"
    course-php: "#AEBBD5"
    course-pda2: "#DAC394"
```

## Typography

Use Lora at weight 500 for the launcher and course titles. Inter carries labels, questions, answers, and chat text. JetBrains Mono distinguishes course codes and timers. Keep counts aligned with tabular numerals.

```yaml
typography:
  headline-display:
    fontFamily: Lora
    fontSize: 40px
    fontWeight: 500
    lineHeight: 1.08
    letterSpacing: -0.025em
  headline-lg:
    fontFamily: Lora
    fontSize: 28px
    fontWeight: 500
    lineHeight: 1.15
    letterSpacing: -0.02em
  headline-md:
    fontFamily: Inter
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: -0.015em
  headline-sm:
    fontFamily: Inter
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
    fontFamily: Inter
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: 0em
    fontFeature: tnum
  label-md:
    fontFamily: Inter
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
      fontFamily: Lora
      fontSize: 30px
      fontWeight: 500
      lineHeight: 1.12
      letterSpacing: -0.02em
    headline-lg:
      fontFamily: Lora
      fontSize: 24px
      fontWeight: 500
      lineHeight: 1.18
      letterSpacing: -0.02em
    headline-md:
      fontFamily: Inter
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
      fontFamily: Lora
      fontSize: 40px
      fontWeight: 500
      lineHeight: 1.08
      letterSpacing: -0.025em
    headline-lg:
      fontFamily: Lora
      fontSize: 28px
      fontWeight: 500
      lineHeight: 1.15
      letterSpacing: -0.02em
    headline-md:
      fontFamily: Inter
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

Clarity Desk is structured on a 4-point/8-point spatial rhythm inside a centered `68rem` (`1088px`) application frame, with prose and conversational reading width capped at `46rem` (`736px`) for comfortable scanning. Three structural fixes govern all viewports:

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
  max-width: 1088px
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

- **Layer 0 — Canvas (`canvas`):** `#F8F9F7` in light mode, `#141517` in dark mode. Assistant prose in `/chat` and `Ask / Tutor`, open ledgers, and page headings sit directly on the canvas with zero card wrappers.
- **Layer 1 — Primary Surface (`surface`):** `#FFFFFF` in light mode, `#1D1E21` in dark mode. Used for interactive setup modules, active exam question panels, course cards, and dialogs, bounded by `1px solid line` (`#DFE5E1` light / `#33353B` dark) and a soft shadow (`0 2px 5px` with 3% opacity in light mode and 10% in dark mode).
- **Layer 2 — Recessed & Track Surfaces (`surface-subtle`, `surface-raised`):** `#EFF2EF` / `#E5EBE7` in light mode, `#26282C` / `#313338` in dark mode. Used for segmented control tracks, hover states, secondary fills, and option hover washes without extra borders.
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
- **Button and action labels:** Use concise verb-first phrases naming the outcome (`Start practice exam V1`, `Resume attempt`, `Generate exam`, `Check answer`, `Explain with Tutor`, `Open PDF`), never vague labels (`OK`, `Submit`, `Go`). Reserve `Submit exam` solely for final grading confirmation.
- **Empty, loading, and error states:** Empty states explain in one sentence what belongs in the view and offer one direct next action (`No missed or flagged items yet — start a premade exam or quick drill to populate your queue.`). Loading states show calm inline status (`Building 15 pharmacology questions…`) rather than bouncing spinners. Error states name what failed and provide the exact recovery action (`AI builder is unavailable right now — switch to Premade exams or retry in a moment.`).
- **Numbers, dates, and units:** Use `tabular-nums` for all timers (`44:12`), counts (`Q 4 / 34`), percentages (`82%`), and page citations (`p. 14`). Format course codes in `JetBrains Mono` (`PHAR 7834`), keep units separated by a space where clinically standard (`50 mg/L`, `12 h`, `45 min`), and format relative dates concisely (`Today`, `2d ago`).

## Components

Use control-line for inputs, secondary buttons, answer choices, and other interactive borders. Keep keyboard focus visible with a 2px outline and a 2px offset.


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
- **Do** enforce a single primary action per task state (e.g., `Start practice exam V1` in Premade practice, `Generate exam` in AI builder, `Submit exam` in confirmation).
- **Do** keep `Ask / Tutor` and `/chat` assistant prose unboxed directly on `canvas` within the `736px` (`46rem`) reading measure, anchored by a single elevated `composer-pill`.
- **Do** keep Exam Focus mobile ergonomics unobstructed: keep `Submit exam` visible without opening a collapsed accordion, dock the status bar cleanly below the `56px` header without negative margins, and apply `env(safe-area-inset-bottom)` so sticky controls never cover answer choices.
- **Do** group dense `Performance by objective` rows by topic and collapse excess `#page=N` citation chips behind a `+N more sources` disclosure when more than three sources apply.
- **Keep** dark backgrounds neutral, including panels, menus, and form fields.
- **Don't** nest bordered cards inside bordered cards or wrap full-width layouts inside extra decorative containers.
- **Don't** apply `9999px` pill radii to primary buttons, course cards, or filter rows when `10px` (`{rounded.md}`) creates cleaner hierarchy; reserve `full` for avatars, circular send buttons, and compact status/citation chips.
- **Don't** add `* { transition-duration: 0.01ms !important }` in reduced-motion media queries; opt spatial transforms and view transitions into `@media (prefers-reduced-motion: no-preference)` instead.
