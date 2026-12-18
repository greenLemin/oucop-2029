"use client";

import { useCallback, useEffect, useState } from "react";
import { Calculator, Check, Copy, CornerDownLeft, Delete, X } from "lucide-react";
import { useAnchoredMenu } from "@/hooks/use-anchored-menu";
import { addDecimal, applyUnaryOp, evaluateExpression, subtractDecimal } from "./exam-calc-engine";
import styles from "./ExamCalculator.module.css";

type CalcMode = "basic" | "scientific";

export function ExamCalculator({
  disabled,
  canInsert,
  onInsert,
}: {
  disabled?: boolean;
  canInsert?: boolean;
  onInsert?: (value: string) => void;
}) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredMenu("bottom", "end");
  const [mode, setMode] = useState<CalcMode>("scientific");
  const [expression, setExpression] = useState("");
  const [display, setDisplay] = useState("0");
  const [error, setError] = useState("");
  const [evaluated, setEvaluated] = useState(false);
  const [memory, setMemory] = useState<string>("0");
  const [copied, setCopied] = useState(false);

  const hasMemory = memory !== "0" && memory !== "";

  const appendToken = useCallback(
    (token: string) => {
      setError("");
      const isOperator = /^[+\-*/^]$/.test(token);
      if (evaluated) {
        if (isOperator) {
          setExpression((display === "Error" ? "0" : display) + token);
        } else {
          setExpression(token);
        }
        setEvaluated(false);
        return;
      }
      setExpression((prev) => {
        if (!prev && isOperator && token !== "-") return "0" + token;
        return prev + token;
      });
    },
    [display, evaluated],
  );

  const appendFunction = useCallback(
    (fn: "ln(" | "log10(" | "exp(" | "sqrt(") => {
      setError("");
      if (evaluated && display !== "Error") {
        setExpression(`${fn}${display})`);
        setEvaluated(false);
        return;
      }
      setExpression((prev) => prev + fn);
      setEvaluated(false);
    },
    [display, evaluated],
  );

  const evaluate = useCallback(() => {
    const target = expression || display;
    const res = evaluateExpression(target);
    if (!res.ok) {
      setError(res.error);
      setDisplay("Error");
      setEvaluated(true);
      return;
    }
    setError("");
    setDisplay(res.formatted);
    setExpression(res.formatted);
    setEvaluated(true);
  }, [display, expression]);

  const applyImmediate = useCallback(
    (op: "sq" | "inv" | "neg" | "pct") => {
      const target = expression || display;
      const res = applyUnaryOp(target, op);
      if (!res.ok) {
        setError(res.error);
        setDisplay("Error");
        setEvaluated(true);
        return;
      }
      setError("");
      setDisplay(res.formatted);
      setExpression(res.formatted);
      setEvaluated(true);
    },
    [display, expression],
  );

  const clearAll = useCallback(() => {
    setExpression("");
    setDisplay("0");
    setError("");
    setEvaluated(false);
  }, []);

  const backspace = useCallback(() => {
    setError("");
    if (evaluated) {
      clearAll();
      return;
    }
    setExpression((prev) => prev.slice(0, -1));
  }, [clearAll, evaluated]);

  const handleMemory = useCallback(
    (action: "MC" | "MR" | "M+" | "M-") => {
      setError("");
      if (action === "MC") {
        setMemory("0");
        return;
      }
      if (action === "MR") {
        if (evaluated) {
          setExpression(memory);
          setDisplay(memory);
          setEvaluated(false);
        } else {
          setExpression((prev) => prev + memory);
        }
        return;
      }
      const target = expression || display;
      const res = action === "M+" ? addDecimal(memory, target) : subtractDecimal(memory, target);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setMemory(res.formatted);
      setEvaluated(true);
    },
    [display, evaluated, expression, memory],
  );

  const currentNumericOutput = useCallback(() => {
    if (expression && !evaluated) {
      const res = evaluateExpression(expression);
      if (res.ok) return res.formatted;
    }
    return display !== "Error" ? display : "";
  }, [display, evaluated, expression]);

  const copyResult = useCallback(async () => {
    const value = currentNumericOutput();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setError("Clipboard unavailable");
    }
  }, [currentNumericOutput]);

  const insertResult = useCallback(() => {
    const value = currentNumericOutput();
    if (!value || !onInsert) return;
    onInsert(value);
    close();
  }, [close, currentNumericOutput, onInsert]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const active = document.activeElement;
      const insideCalc = Boolean(popoverRef.current && active && popoverRef.current.contains(active));
      const typingElsewhere =
        !insideCalc &&
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT" || active.isContentEditable);
      if (typingElsewhere) return;

      if (event.key === "Escape") {
        close();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (/^[0-9.]$/.test(event.key)) {
        event.preventDefault();
        appendToken(event.key);
      } else if (event.key === "+" || event.key === "-" || event.key === "*" || event.key === "/" || event.key === "^" || event.key === "(" || event.key === ")") {
        event.preventDefault();
        appendToken(event.key);
      } else if (event.key === "Enter" || event.key === "=") {
        event.preventDefault();
        evaluate();
      } else if (event.key === "Backspace") {
        event.preventDefault();
        backspace();
      } else if (event.key === "Delete" || event.key === "c" || event.key === "C") {
        event.preventDefault();
        clearAll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [appendToken, backspace, clearAll, close, evaluate, open, popoverRef]);

  const livePreview = !evaluated && expression ? (() => {
    const res = evaluateExpression(expression);
    return res.ok ? res.formatted : "";
  })() : "";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={styles.trigger}
        popoverTarget={id}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Calculator"
        disabled={disabled}
      >
        <Calculator size={15} aria-hidden="true" />
        <span>Calculator</span>
      </button>

      <div
        id={id}
        ref={popoverRef}
        popover="auto"
        data-placement="bottom"
        data-align="end"
        role="dialog"
        aria-label="Exam calculator"
        className={`app-popover ${styles.popover}`}
      >
        <div className={styles.header}>
          <div className={styles.modeTrack} role="tablist" aria-label="Calculator mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "basic"}
              className={mode === "basic" ? styles.modeActive : styles.modeTab}
              onClick={() => setMode("basic")}
            >
              Basic
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "scientific"}
              className={mode === "scientific" ? styles.modeActive : styles.modeTab}
              onClick={() => setMode("scientific")}
            >
              Scientific
            </button>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="Close calculator"
            onClick={close}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.screen} aria-live="polite">
          <div className={styles.screenMeta}>
            <span className={styles.memoryBadge} role="status" aria-label={hasMemory ? `Memory ${memory}` : undefined}>
              {hasMemory ? `M = ${memory}` : "\u00A0"}
            </span>
            <span className={styles.expression}>{expression || "0"}</span>
          </div>
          <output className={error ? `${styles.result} ${styles.resultError}` : styles.result}>
            {error || (evaluated ? display : livePreview || display)}
          </output>
        </div>

        <div className={styles.utilityRow}>
          <button type="button" className={styles.memBtn} onClick={() => handleMemory("MC")} aria-label="Memory clear">MC</button>
          <button type="button" className={styles.memBtn} onClick={() => handleMemory("MR")} aria-label="Memory recall">MR</button>
          <button type="button" className={styles.memBtn} onClick={() => handleMemory("M+")} aria-label="Memory add">M+</button>
          <button type="button" className={styles.memBtn} onClick={() => handleMemory("M-")} aria-label="Memory subtract">M−</button>
          <button type="button" className={styles.actionBtn} onClick={() => void copyResult()} aria-label="Copy result">
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          {canInsert && onInsert && (
            <button type="button" className={styles.insertBtn} onClick={insertResult} aria-label="Insert result into answer field">
              <CornerDownLeft size={13} aria-hidden="true" />
              <span>Use</span>
            </button>
          )}
        </div>

        {mode === "scientific" && (
          <div className={styles.sciGrid} role="group" aria-label="Scientific functions">
            <button type="button" className={styles.sciKey} onClick={() => appendFunction("ln(")}>ln</button>
            <button type="button" className={styles.sciKey} onClick={() => appendFunction("log10(")}>log₁₀</button>
            <button type="button" className={styles.sciKey} onClick={() => appendFunction("exp(")}>eˣ</button>
            <button type="button" className={styles.sciKey} onClick={() => appendFunction("sqrt(")}>√</button>
            <button type="button" className={styles.sciKey} onClick={() => appendToken("^")}>xʸ</button>
            <button type="button" className={styles.sciKey} onClick={() => applyImmediate("sq")}>x²</button>
            <button type="button" className={styles.sciKey} onClick={() => applyImmediate("inv")}>1/x</button>
            <button type="button" className={styles.sciKey} onClick={() => appendToken("(")}>(</button>
            <button type="button" className={styles.sciKey} onClick={() => appendToken(")")}>)</button>
            <button type="button" className={styles.sciKey} onClick={() => appendToken("π")}>π</button>
          </div>
        )}

        <div className={styles.keypad} role="group" aria-label="Calculator keypad">
          <button type="button" className={styles.keySubtle} onClick={clearAll}>C</button>
          <button type="button" className={styles.keySubtle} onClick={backspace} aria-label="Backspace">
            <Delete size={15} aria-hidden="true" />
          </button>
          <button type="button" className={styles.keySubtle} onClick={() => applyImmediate("pct")}>%</button>
          <button type="button" className={styles.keyOp} onClick={() => appendToken("/")} aria-label="Divide">÷</button>

          <button type="button" className={styles.key} onClick={() => appendToken("7")}>7</button>
          <button type="button" className={styles.key} onClick={() => appendToken("8")}>8</button>
          <button type="button" className={styles.key} onClick={() => appendToken("9")}>9</button>
          <button type="button" className={styles.keyOp} onClick={() => appendToken("*")} aria-label="Multiply">×</button>

          <button type="button" className={styles.key} onClick={() => appendToken("4")}>4</button>
          <button type="button" className={styles.key} onClick={() => appendToken("5")}>5</button>
          <button type="button" className={styles.key} onClick={() => appendToken("6")}>6</button>
          <button type="button" className={styles.keyOp} onClick={() => appendToken("-")} aria-label="Subtract">−</button>

          <button type="button" className={styles.key} onClick={() => appendToken("1")}>1</button>
          <button type="button" className={styles.key} onClick={() => appendToken("2")}>2</button>
          <button type="button" className={styles.key} onClick={() => appendToken("3")}>3</button>
          <button type="button" className={styles.keyOp} onClick={() => appendToken("+")} aria-label="Add">+</button>

          <button type="button" className={styles.keySubtle} onClick={() => applyImmediate("neg")} aria-label="Toggle sign">±</button>
          <button type="button" className={styles.key} onClick={() => appendToken("0")}>0</button>
          <button type="button" className={styles.key} onClick={() => appendToken(".")}>.</button>
          <button type="button" className={styles.keyPrimary} onClick={evaluate} aria-label="Equals">=</button>
        </div>
      </div>
    </>
  );
}
