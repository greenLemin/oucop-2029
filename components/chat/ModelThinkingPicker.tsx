"use client";

import { useCallback, useMemo } from "react";
import { Check, ChevronDown, Sparkles } from "lucide-react";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import { useRovingRadioGroup } from "@/hooks/use-roving-radio";
import {
  compactModelName,
  effortLabel,
  modelCapabilityNote,
  type Model,
} from "./types";

type Props = {
  owner?: boolean;
  models: Model[];
  loading?: boolean;
  modelKey: string;
  effort: string;
  onSelect: (modelKey: string, effort: string) => void;
  disabled?: boolean;
};

export function ModelThinkingPicker({
  owner = false,
  models,
  loading = false,
  modelKey,
  effort,
  onSelect,
  disabled,
}: Props) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    placement: "top",
    align: "end",
  });
  const verified = useMemo(
    () => models.filter((m) => m.status === "verified"),
    [models],
  );
  const active =
    verified.find((m) => m.key === modelKey) ?? verified[0];
  const activeEffort = active?.efforts.includes(effort)
    ? effort
    : (active?.defaultEffort ?? effort);

  const verifiedKeys = useMemo(() => verified.map((m) => m.key), [verified]);
  const handleSelectModel = useCallback(
    (nextKey: string) => {
      const target = verified.find((m) => m.key === nextKey);
      if (!target) return;
      const nextEffort = target.efforts.includes(activeEffort)
        ? activeEffort
        : target.defaultEffort;
      onSelect(target.key, nextEffort);
    },
    [verified, activeEffort, onSelect],
  );
  const modelRadioGroup = useRovingRadioGroup({
    values: verifiedKeys,
    value: active?.key,
    onChange: handleSelectModel,
  });

  const effortValues = useMemo(() => active?.efforts ?? [], [active]);
  const handleSelectEffort = useCallback(
    (level: string) => {
      if (!active) return;
      onSelect(active.key, level);
    },
    [active, onSelect],
  );
  const effortRadioGroup = useRovingRadioGroup({
    values: effortValues,
    value: activeEffort,
    onChange: handleSelectEffort,
  });

  return (
    <div className="chat-picker-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="chat-model-pill"
        popoverTarget={id}
        aria-controls={id}
        aria-expanded={open}
        aria-busy={loading || undefined}
        disabled={disabled || loading}
        title={
          loading
            ? "Loading model…"
            : active
              ? `${active.label} · Thinking: ${effortLabel(activeEffort)}`
              : "No models verified yet"
        }
      >
        <span className="chat-model-pill-name">
          {loading
            ? "Loading model…"
            : active
              ? compactModelName(active.label)
              : "No model ready"}
        </span>
        {!loading && active && activeEffort && (
          <>
            <span className="chat-model-pill-sep" aria-hidden="true">
              ·
            </span>
            <span className="chat-model-pill-effort">
              {effortLabel(activeEffort)}
            </span>
          </>
        )}
        <ChevronDown size={14} aria-hidden="true" />
      </button>

      <div
        id={id}
        ref={popoverRef}
        popover="auto"
        role="group"
        className="chat-popover chat-model-popover"
        data-align="end"
        aria-label="Model and thinking level"
      >
        <div className="chat-popover-section">
          <div className="chat-popover-heading">Model</div>
          {verified.length === 0 ? (
            <p className="chat-popover-empty">
              {owner
                ? "No models verified yet. Check Model status in the sidebar."
                : "AI chat is temporarily unavailable. Try again in a moment or use premade exams."}
            </p>
          ) : (
            <div className="chat-model-list" role="radiogroup" aria-label="Model">
              {verified.map((m, idx) => {
                const selected = m.key === active?.key;
                const radioProps = modelRadioGroup.getRadioProps(idx);
                return (
                  <button
                    key={m.key}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    {...radioProps}
                    className={
                      "chat-model-option" + (selected ? " is-selected" : "")
                    }
                    onClick={() => handleSelectModel(m.key)}
                  >
                    <span className="chat-model-option-main">
                      <span className="chat-model-option-name">{m.label}</span>
                      <span className="chat-model-option-note">
                        {modelCapabilityNote(m)}
                      </span>
                    </span>
                    <span className="chat-option-check" aria-hidden="true">
                      {selected ? <Check size={15} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {active && active.efforts.length > 0 && (
          <div className="chat-popover-section chat-effort-section">
            <div className="chat-popover-heading">
              <Sparkles size={13} aria-hidden="true" />
              <span>Thinking</span>
            </div>
            <div
              className="chat-effort-grid"
              role="radiogroup"
              aria-label="Thinking depth"
            >
              {active.efforts.map((level, idx) => {
                const selected = level === activeEffort;
                const radioProps = effortRadioGroup.getRadioProps(idx);
                return (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    {...radioProps}
                    className={
                      "chat-effort-chip" + (selected ? " is-selected" : "")
                    }
                    onClick={() => {
                      onSelect(active.key, level);
                      close();
                    }}
                  >
                    {effortLabel(level)}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
