"use client";

import { Check, ChevronDown, Sparkles } from "lucide-react";
import { useAnchoredMenu } from "@/hooks/use-anchored-menu";
import { useRovingRadioGroup } from "@/hooks/use-roving-radio-group";
import {
  compactModelName,
  effortLabel,
  modelCapabilityNote,
  type Model,
} from "./types";

type Props = {
  models: Model[];
  modelKey: string;
  effort: string;
  onSelect: (modelKey: string, effort: string) => void;
  disabled?: boolean;
  loading?: boolean;
};

export function ModelThinkingPicker({
  models,
  modelKey,
  effort,
  onSelect,
  disabled,
  loading = false,
}: Props) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredMenu("top", "end");
  const verified = models.filter((m) => m.status === "verified");
  const active =
    verified.find((m) => m.key === modelKey) ?? verified[0];
  const activeEffort = active?.efforts.includes(effort)
    ? effort
    : (active?.defaultEffort ?? effort);

  const selectModel = (nextModelKey: string) => {
    const target = verified.find((m) => m.key === nextModelKey);
    if (!target) return;
    const nextEffort = target.efforts.includes(activeEffort)
      ? activeEffort
      : target.defaultEffort;
    onSelect(target.key, nextEffort);
  };

  const modelRadio = useRovingRadioGroup({
    values: verified.map((m) => m.key),
    selectedValue: active?.key,
    onSelect: selectModel,
  });

  const effortRadio = useRovingRadioGroup({
    values: active?.efforts ?? [],
    selectedValue: activeEffort,
    onSelect: (level) => {
      if (active) onSelect(active.key, level);
    },
  });

  return (
    <div className="chat-picker-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="chat-model-pill"
        popoverTarget={id}
        aria-expanded={open}
        disabled={disabled || loading || verified.length === 0}
        title={
          loading
            ? "Loading models…"
            : active
              ? `${active.label} · Thinking: ${effortLabel(activeEffort)}`
              : "Select model"
        }
      >
        <span className="chat-model-pill-name">
          {loading ? "Loading models…" : active ? compactModelName(active.label) : "No model ready"}
        </span>
        {active && activeEffort && (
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
        className="chat-popover chat-model-popover"
        data-align="end"
        role="dialog"
        aria-label="Model and thinking level"
      >
        <div className="chat-popover-section">
          <div className="chat-popover-heading">Model</div>
          {verified.length === 0 ? (
            <p className="chat-popover-empty">
              No models verified yet. Check Model status in the sidebar.
            </p>
          ) : (
            <div className="chat-model-list" role="radiogroup" aria-label="Model">
              {verified.map((m) => {
                const selected = m.key === active?.key;
                return (
                  <button
                    key={m.key}
                    type="button"
                    {...modelRadio.getItemProps(m.key)}
                    className={
                      "chat-model-option" + (selected ? " is-selected" : "")
                    }
                    onClick={() => selectModel(m.key)}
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
              {active.efforts.map((level) => {
                const selected = level === activeEffort;
                return (
                  <button
                    key={level}
                    type="button"
                    {...effortRadio.getItemProps(level)}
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
