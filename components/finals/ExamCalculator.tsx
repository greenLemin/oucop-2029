"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import Decimal from "decimal.js";
import { Check, ChevronDown, Copy, Delete, GripVertical, Move, Trash2, X } from "lucide-react";
import { wrapModalTabFocus } from "@/hooks/use-modal-focus-trap";
import { useNativeDialog } from "@/hooks/use-native-dialog";
import {
  clampCalculatorPosition,
  clearLastEntry,
  evaluateCalculatorExpression,
  formatCalculatorDecimal,
  getCalculatorDockPosition,
  getNextCalculatorDockCorner,
  toggleExpressionSign,
  type CalculatorDockCorner,
  type CalculatorPosition,
} from "@/lib/finals/calculator-engine";
import styles from "./ExamCalculator.module.css";

export type CalculatorMode = "5-function" | "scientific";

type HistoryEntry = {
  id: number;
  expression: string;
  result: string;
};

const MAX_HISTORY = 10;
const MOBILE_MEDIA_QUERY = "(max-width: 54rem)";

const DOCK_CORNER_LABELS: Record<CalculatorDockCorner, string> = {
  "bottom-right": "bottom right",
  "bottom-left": "bottom left",
  "top-right": "top right",
  "top-left": "top left",
};

function subscribeMobileViewport(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const media = window.matchMedia(MOBILE_MEDIA_QUERY);
  media.addEventListener("change", onChange);
  window.addEventListener("resize", onChange);
  return () => {
    media.removeEventListener("change", onChange);
    window.removeEventListener("resize", onChange);
  };
}

const getMobileViewportSnapshot = () =>
  typeof window === "undefined" || typeof window.matchMedia !== "function"
    ? false
    : window.matchMedia(MOBILE_MEDIA_QUERY).matches;

const getServerMobileSnapshot = () => false;

function useMobileCalculatorViewport(): boolean {
  return useSyncExternalStore(
    subscribeMobileViewport,
    getMobileViewportSnapshot,
    getServerMobileSnapshot,
  );
}

function MobileCalculatorDialog({
  titleId,
  mode,
  onClose,
  onKeyDown,
  children,
}: {
  titleId: string;
  mode: CalculatorMode;
  onClose: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
}) {
  const { dialogRef, dialogHandlers } = useNativeDialog({
    open: true,
    onClose,
    preventCancel: true,
  });

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      dialogRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [dialogRef]);

  return (
    <dialog
      ref={dialogRef}
      className={styles.mobileDialog}
      aria-labelledby={titleId}
      aria-modal="true"
      closedby="any"
      data-exam-calculator="true"
      data-calculator-mode={mode}
      tabIndex={-1}
      onKeyDown={(event) => {
        onKeyDown(event);
        wrapModalTabFocus(event, dialogRef.current);
      }}
      {...dialogHandlers}
    >
      {children}
    </dialog>
  );
}

const DISPLAY_OP: Record<string, string> = {
  "+": " + ",
  "-": " − ",
  "*": " × ",
  "/": " ÷ ",
  "^": "^",
};

export interface ExamCalculatorProps {
  open: boolean;
  onClose: () => void;
}

export default function ExamCalculator({ open, onClose }: ExamCalculatorProps) {
  const isMobile = useMobileCalculatorViewport();
  const [mode, setMode] = useState<CalculatorMode>("scientific");
  const [expression, setExpression] = useState("");
  const [display, setDisplay] = useState("0");
  const [error, setError] = useState("");
  const [evaluated, setEvaluated] = useState(false);
  const [memory, setMemory] = useState<Decimal | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [position, setPosition] = useState<CalculatorPosition | null>(null);
  const [dockCorner, setDockCorner] = useState<CalculatorDockCorner>("bottom-right");
  const [dockAnnouncement, setDockAnnouncement] = useState("");
  const [dragging, setDragging] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const historyIdCounter = useRef(1);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastInputWasKeyboardExprRef = useRef(false);
  const closeDispatchedRef = useRef(false);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origLeft: number;
    origTop: number;
    width: number;
    height: number;
  } | null>(null);

  const historyListId = useId();
  const titleId = useId();

  const handleClose = useCallback(() => {
    if (!open || closeDispatchedRef.current) return;
    closeDispatchedRef.current = true;
    onClose();
  }, [onClose, open]);

  // Reset close guard and focus the desktop calculator dialog when opened
  useEffect(() => {
    if (!open) return;
    closeDispatchedRef.current = false;
    lastInputWasKeyboardExprRef.current = false;
    if (isMobile) return;
    const raf = requestAnimationFrame(() => {
      rootRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, isMobile]);

  // Clean up copy feedback timer
  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Re-clamp dragged desktop position when window resizes
  useEffect(() => {
    if (!open || !position) return;
    function handleResize() {
      if (window.matchMedia(MOBILE_MEDIA_QUERY).matches) return;
      const el = rootRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setPosition((prev) => {
        if (!prev) return prev;
        return clampCalculatorPosition({
          left: prev.left,
          top: prev.top,
          width: rect.width,
          height: rect.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          margin: 8,
        });
      });
    }
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [open, position]);

  const recordHistory = useCallback((exprText: string, resultText: string) => {
    const cleanExpr = exprText.trim();
    if (!cleanExpr) return;
    setHistory((prev) => [
      { id: historyIdCounter.current++, expression: cleanExpr, result: resultText },
      ...prev,
    ].slice(0, MAX_HISTORY));
  }, []);

  const appendDigitOrDot = useCallback((char: string) => {
    setError("");
    if (evaluated) {
      const next = char === "." ? "0." : char;
      setExpression(next);
      setDisplay(next);
      setEvaluated(false);
      return;
    }
    setExpression((prev) => {
      const base = prev;
      if (char === ".") {
        // Prevent multiple dots in the same trailing number
        const trailing = /[0-9.]*$/.exec(base)?.[0] ?? "";
        if (trailing.includes(".")) return base;
        const next = trailing === "" ? `${base}0.` : `${base}.`;
        setDisplay(next);
        return next;
      }
      const next = base === "0" ? char : `${base}${char}`;
      setDisplay(next);
      return next;
    });
  }, [evaluated]);

  const appendOperator = useCallback((op: "+" | "-" | "*" | "/" | "^") => {
    setError("");
    const formatted = DISPLAY_OP[op] ?? op;
    if (evaluated) {
      const base = display && display !== "Error" ? display : "0";
      const next = `${base}${formatted}`;
      setExpression(next);
      setDisplay(next);
      setEvaluated(false);
      return;
    }
    setExpression((prev) => {
      const trimmed = prev.trimEnd();
      if (!trimmed) {
        if (op === "-") {
          setDisplay("-");
          return "-";
        }
        const next = `0${formatted}`;
        setDisplay(next);
        return next;
      }
      // Replace trailing binary operator if another is pressed
      if (/[+\-*/^×÷−]$/.test(trimmed) && !(op === "-" && /[*/^×÷(]$/.test(trimmed))) {
        const replaced = trimmed.replace(/[+\-*/^×÷−]+$/, "").trimEnd() + formatted;
        setDisplay(replaced);
        return replaced;
      }
      const next = `${trimmed}${formatted}`;
      setDisplay(next);
      return next;
    });
  }, [display, evaluated]);

  const appendParen = useCallback((paren: "(" | ")") => {
    setError("");
    if (evaluated && paren === "(") {
      setExpression("(");
      setDisplay("(");
      setEvaluated(false);
      return;
    }
    setEvaluated(false);
    setExpression((prev) => {
      const next = `${prev}${paren}`;
      setDisplay(next);
      return next;
    });
  }, [evaluated]);

  const appendConstant = useCallback((symbol: "π") => {
    setError("");
    if (evaluated) {
      setExpression(symbol);
      setDisplay(symbol);
      setEvaluated(false);
      return;
    }
    setExpression((prev) => {
      const next = prev === "0" ? symbol : `${prev}${symbol}`;
      setDisplay(next);
      return next;
    });
  }, [evaluated]);

  const applyFunctionKey = useCallback((fn: "ln" | "log" | "sqrt" | "exp" | "pow10" | "inv") => {
    setError("");
    // If a result was just evaluated, apply the unary function directly to that result
    if (evaluated && display && display !== "Error") {
      const wrappedExpr =
        fn === "exp"
          ? `exp(${display})`
          : fn === "pow10"
            ? `10^(${display})`
            : fn === "inv"
              ? `1 / (${display})`
              : `${fn}(${display})`;
      const evalExpr = fn === "pow10" ? `pow10(${display})` : fn === "inv" ? `inv(${display})` : `${fn}(${display})`;
      const res = evaluateCalculatorExpression(evalExpr);
      if (res.ok) {
        setExpression(wrappedExpr);
        setDisplay(res.value);
        setEvaluated(true);
        recordHistory(wrappedExpr, res.value);
      } else {
        setError(res.error);
      }
      return;
    }

    const token =
      fn === "pow10"
        ? "10^("
        : fn === "inv"
          ? "1/("
          : fn === "sqrt"
            ? "sqrt("
            : `${fn}(`;

    setEvaluated(false);
    setExpression((prev) => {
      const next = prev === "0" ? token : `${prev}${token}`;
      setDisplay(next);
      return next;
    });
  }, [display, evaluated, recordHistory]);

  const handlePercent = useCallback(() => {
    setError("");
    if (evaluated && display && display !== "Error") {
      const expr = `${display}%`;
      const res = evaluateCalculatorExpression(expr);
      if (res.ok) {
        setExpression(expr);
        setDisplay(res.value);
        setEvaluated(true);
        recordHistory(expr, res.value);
      } else {
        setError(res.error);
      }
      return;
    }
    setExpression((prev) => {
      if (!prev.trim()) return prev;
      const next = `${prev}%`;
      setDisplay(next);
      return next;
    });
  }, [display, evaluated, recordHistory]);

  const handleToggleSign = useCallback(() => {
    setError("");
    if (evaluated && display && display !== "Error") {
      const next = display.startsWith("-") ? display.slice(1) : display === "0" ? "0" : `-${display}`;
      setExpression(next);
      setDisplay(next);
      return;
    }
    setExpression((prev) => {
      const next = toggleExpressionSign(prev);
      setDisplay(next || "0");
      return next;
    });
  }, [display, evaluated]);

  const handleBackspace = useCallback(() => {
    setError("");
    if (evaluated) {
      setExpression("");
      setDisplay("0");
      setEvaluated(false);
      return;
    }
    setExpression((prev) => {
      const trimmed = prev.replace(/\s+$/, "");
      // Remove trailing function name + open paren as a single unit when present
      const fnMatch = /(?:ln|log|sqrt|exp|pow10|inv)\($/.exec(trimmed);
      const next = fnMatch
        ? trimmed.slice(0, trimmed.length - fnMatch[0].length)
        : trimmed.slice(0, -1).replace(/\s+$/, "");
      setDisplay(next || "0");
      return next;
    });
  }, [evaluated]);

  const handleClearEntry = useCallback(() => {
    setError("");
    if (evaluated) {
      setExpression("");
      setDisplay("0");
      setEvaluated(false);
      return;
    }
    setExpression((prev) => {
      const next = clearLastEntry(prev);
      setDisplay(next || "0");
      return next;
    });
  }, [evaluated]);

  const handleClearAll = useCallback(() => {
    setError("");
    setExpression("");
    setDisplay("0");
    setEvaluated(false);
  }, []);

  const evaluate = useCallback(() => {
    const source = expression.trim();
    if (!source) return;
    // Auto-close any unclosed parentheses for smoother entry
    const openCount = (source.match(/\(/g) ?? []).length;
    const closeCount = (source.match(/\)/g) ?? []).length;
    const balanced = openCount > closeCount ? `${source}${")".repeat(openCount - closeCount)}` : source;

    const result = evaluateCalculatorExpression(balanced);
    if (result.ok) {
      setError("");
      setExpression(balanced);
      setDisplay(result.value);
      setEvaluated(true);
      recordHistory(balanced, result.value);
    } else {
      setError(result.error);
    }
  }, [expression, recordHistory]);

  const resolveCurrentDecimal = useCallback((): Decimal | null => {
    if (expression.trim()) {
      const res = evaluateCalculatorExpression(expression);
      if (res.ok) return res.decimal;
      setError(res.error);
      return null;
    }
    const fallback = evaluateCalculatorExpression(display || "0");
    return fallback.ok ? fallback.decimal : null;
  }, [display, expression]);

  const handleMemoryClear = useCallback(() => {
    setMemory(null);
  }, []);

  const handleMemoryRecall = useCallback(() => {
    if (memory === null) return;
    setError("");
    const memText = formatCalculatorDecimal(memory);
    if (evaluated || !expression.trim() || expression === "0") {
      setExpression(memText);
      setDisplay(memText);
      setEvaluated(false);
      return;
    }
    setExpression((prev) => {
      const next = `${prev}${memText}`;
      setDisplay(next);
      return next;
    });
  }, [evaluated, expression, memory]);

  const handleMemoryAdd = useCallback(() => {
    const val = resolveCurrentDecimal();
    if (!val) return;
    setError("");
    setMemory((prev) => (prev ? prev.plus(val) : val));
  }, [resolveCurrentDecimal]);

  const handleMemorySubtract = useCallback(() => {
    const val = resolveCurrentDecimal();
    if (!val) return;
    setError("");
    setMemory((prev) => (prev ? prev.minus(val) : val.neg()));
  }, [resolveCurrentDecimal]);

  const handleCopy = useCallback(() => {
    const valueToCopy = error ? "" : display;
    if (!valueToCopy) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(valueToCopy).catch(() => {});
    }
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1400);
  }, [display, error]);

  const handleRecallHistory = useCallback((entry: HistoryEntry) => {
    setError("");
    setExpression(entry.result);
    setDisplay(entry.result);
    setEvaluated(false);
  }, []);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      handleClose();
      return;
    }

    if (
      event.key === "Tab" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowDown"
    ) {
      lastInputWasKeyboardExprRef.current = false;
      return;
    }

    if (event.key === "Enter") {
      if (lastInputWasKeyboardExprRef.current || !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        evaluate();
      }
      return;
    }

    if (event.key === "=") {
      event.preventDefault();
      lastInputWasKeyboardExprRef.current = true;
      evaluate();
      return;
    }

    if (event.key === "Backspace") {
      event.preventDefault();
      lastInputWasKeyboardExprRef.current = true;
      handleBackspace();
      return;
    }

    if (event.key === "Delete") {
      event.preventDefault();
      lastInputWasKeyboardExprRef.current = true;
      handleClearAll();
      return;
    }

    if (/^[0-9.]$/.test(event.key)) {
      event.preventDefault();
      lastInputWasKeyboardExprRef.current = true;
      appendDigitOrDot(event.key);
      return;
    }

    if (
      event.key === "+" ||
      event.key === "-" ||
      event.key === "*" ||
      event.key === "/" ||
      event.key === "^"
    ) {
      event.preventDefault();
      lastInputWasKeyboardExprRef.current = true;
      appendOperator(event.key);
      return;
    }

    if (event.key === "(" || event.key === ")") {
      event.preventDefault();
      lastInputWasKeyboardExprRef.current = true;
      appendParen(event.key);
      return;
    }

    if (event.key === "%") {
      event.preventDefault();
      lastInputWasKeyboardExprRef.current = true;
      handlePercent();
    }
  }, [
    appendDigitOrDot,
    appendOperator,
    appendParen,
    evaluate,
    handleBackspace,
    handleClearAll,
    handleClose,
    handlePercent,
  ]);

  const handleCycleDock = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const header = document.querySelector<HTMLElement>(".site-header");
    const topMargin = header
      ? Math.max(16, Math.ceil(header.getBoundingClientRect().bottom) + 8)
      : 16;
    const nextCorner = getNextCalculatorDockCorner(dockCorner);
    setDockCorner(nextCorner);
    setPosition(
      getCalculatorDockPosition({
        corner: nextCorner,
        width: rect.width,
        height: rect.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: 16,
        topMargin,
      }),
    );
    setDockAnnouncement(`Calculator docked to ${DOCK_CORNER_LABELS[nextCorner]}`);
  }, [dockCorner]);

  const handleDragPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element).closest("button")) return;
    if (window.matchMedia(MOBILE_MEDIA_QUERY).matches) return;
    const el = rootRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origLeft: rect.left,
      origTop: rect.top,
      width: rect.width,
      height: rect.height,
    };
    setPosition({ left: Math.round(rect.left), top: Math.round(rect.top) });
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const handleDragPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setPosition(
      clampCalculatorPosition({
        left: drag.origLeft + dx,
        top: drag.origTop + dy,
        width: drag.width,
        height: drag.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: 8,
      }),
    );
  }, []);

  const handleDragPointerEnd = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  if (!open) return null;

  const isScientific = mode === "scientific";
  const nextDockCorner = getNextCalculatorDockCorner(dockCorner);
  const popoverStyle = position
    ? { left: `${position.left}px`, top: `${position.top}px`, right: "auto", bottom: "auto" }
    : undefined;

  const calculatorBody = (
    <>
      <div
        className={styles.header}
        onPointerDown={isMobile ? undefined : handleDragPointerDown}
        onPointerMove={isMobile ? undefined : handleDragPointerMove}
        onPointerUp={isMobile ? undefined : handleDragPointerEnd}
        onPointerCancel={isMobile ? undefined : handleDragPointerEnd}
      >
        <div className={styles.titleGroup}>
          <GripVertical size={15} className={styles.grip} aria-hidden="true" />
          <h2 id={titleId} className={styles.title}>Calculator</h2>
        </div>

        <div className={styles.modeSwitch} role="group" aria-label="Calculator mode">
          <button
            type="button"
            className={styles.modeBtn}
            aria-pressed={!isScientific}
            onClick={() => setMode("5-function")}
          >
            5-function
          </button>
          <button
            type="button"
            className={styles.modeBtn}
            aria-pressed={isScientific}
            onClick={() => setMode("scientific")}
          >
            Scientific
          </button>
        </div>

        <div className={styles.headerActions}>
          {!isMobile && (
            <button
              type="button"
              className={styles.dockBtn}
              aria-label={`Dock calculator to ${DOCK_CORNER_LABELS[nextDockCorner]}`}
              title={`Dock to ${DOCK_CORNER_LABELS[nextDockCorner]}`}
              onClick={handleCycleDock}
            >
              <Move size={15} aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            className={styles.closeBtn}
            aria-label="Close calculator"
            onClick={handleClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <span className={styles.srOnly} role="status" aria-live="polite">
        {dockAnnouncement}
      </span>

      <div className={styles.displaySection}>
        <div className={styles.displayBox}>
          <div className={styles.displayTopRow}>
            <span className={styles.expression} title={expression || undefined}>
              {expression || "\u00A0"}
            </span>
            <div className={styles.displayMeta}>
              {memory !== null && (
                <span className={styles.memoryBadge} title={`Memory: ${formatCalculatorDecimal(memory)}`}>
                  M
                </span>
              )}
              <button
                type="button"
                className={styles.copyBtn}
                disabled={Boolean(error)}
                onClick={handleCopy}
              >
                {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
          </div>
          <div
            className={error ? styles.resultError : styles.resultValue}
            role={error ? "alert" : "status"}
            aria-live="polite"
            data-calculator-display="true"
          >
            {error || display}
          </div>
        </div>

        <div className={styles.historySection}>
          <button
            type="button"
            className={styles.historyToggle}
            aria-expanded={historyOpen}
            aria-controls={historyOpen ? historyListId : undefined}
            onClick={() => setHistoryOpen((prev) => !prev)}
          >
            <span>History ({history.length})</span>
            <ChevronDown
              size={14}
              className={styles.historyChevron + (historyOpen ? " " + styles.historyChevronOpen : "")}
              aria-hidden="true"
            />
          </button>

          {historyOpen && (
            <div id={historyListId} className={styles.historyPanel}>
              {history.length === 0 ? (
                <p className={styles.historyEmpty}>No calculations yet.</p>
              ) : (
                <>
                  <ul className={styles.historyList}>
                    {history.map((entry) => (
                      <li key={entry.id}>
                        <button
                          type="button"
                          className={styles.historyItem}
                          onClick={() => handleRecallHistory(entry)}
                          title={`Recall ${entry.result}`}
                        >
                          <span className={styles.historyExpr}>{entry.expression}</span>
                          <span className={styles.historyRes}>= {entry.result}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div className={styles.historyFooter}>
                    <button
                      type="button"
                      className={styles.clearHistoryBtn}
                      onClick={() => setHistory([])}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      <span>Clear history</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className={styles.keypad}>
        {isScientific && (
          <>
            <div className={styles.sciRow5}>
              <button type="button" className={styles.sciKey} onClick={() => applyFunctionKey("ln")}>ln</button>
              <button type="button" className={styles.sciKey} onClick={() => applyFunctionKey("log")}>log</button>
              <button type="button" className={styles.sciKey} aria-label="ex, e to the power of x" onClick={() => applyFunctionKey("exp")}><span>e<sup>x</sup></span></button>
              <button type="button" className={styles.sciKey} aria-label="10x, 10 to the power of x" onClick={() => applyFunctionKey("pow10")}><span>10<sup>x</sup></span></button>
              <button type="button" className={styles.sciKey} aria-label="xy, x to the power of y" onClick={() => appendOperator("^")}><span>x<sup>y</sup></span></button>
            </div>
            <div className={styles.sciRow4}>
              <button type="button" className={styles.sciKey} aria-label="1/x, reciprocal" onClick={() => applyFunctionKey("inv")}>1/x</button>
              <button type="button" className={styles.sciKey} aria-label="Left parenthesis" onClick={() => appendParen("(")}>(</button>
              <button type="button" className={styles.sciKey} aria-label="Right parenthesis" onClick={() => appendParen(")")}>)</button>
              <button type="button" className={styles.sciKey} aria-label="Pi" onClick={() => appendConstant("π")}>π</button>
            </div>
          </>
        )}

        <div className={styles.memoryRow}>
          <button type="button" className={styles.memKey} aria-label="MC, memory clear" onClick={handleMemoryClear}>MC</button>
          <button type="button" className={styles.memKey} aria-label="MR, memory recall" disabled={memory === null} onClick={handleMemoryRecall}>MR</button>
          <button type="button" className={styles.memKey} aria-label="M+, memory add" onClick={handleMemoryAdd}>M+</button>
          <button type="button" className={styles.memKey} aria-label="M-, memory subtract" onClick={handleMemorySubtract}>M-</button>
          <button type="button" className={styles.clearEntryKey} aria-label="CE, clear entry" onClick={handleClearEntry}>CE</button>
          <button type="button" className={styles.clearKey} aria-label="Clear all" onClick={handleClearAll}>C</button>
        </div>

        <div className={styles.utilityRow}>
          <button type="button" className={styles.opKey} aria-label="Square root" onClick={() => applyFunctionKey("sqrt")}>√</button>
          <button type="button" className={styles.opKey} aria-label="Percent" onClick={handlePercent}>%</button>
          <button type="button" className={styles.opKey} aria-label="Backspace" onClick={handleBackspace}>
            <Delete size={16} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.digitGrid}>
          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("7")}>7</button>
          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("8")}>8</button>
          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("9")}>9</button>
          <button type="button" className={styles.opKey} aria-label="Divide" onClick={() => appendOperator("/")}>÷</button>

          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("4")}>4</button>
          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("5")}>5</button>
          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("6")}>6</button>
          <button type="button" className={styles.opKey} aria-label="Multiply" onClick={() => appendOperator("*")}>×</button>

          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("1")}>1</button>
          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("2")}>2</button>
          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("3")}>3</button>
          <button type="button" className={styles.opKey} aria-label="Subtract" onClick={() => appendOperator("-")}>−</button>

          <button type="button" className={styles.digitKey} onClick={() => appendDigitOrDot("0")}>0</button>
          <button type="button" className={styles.digitKey} aria-label="Decimal point" onClick={() => appendDigitOrDot(".")}>.</button>
          <button type="button" className={styles.digitKey} aria-label="Toggle sign" onClick={handleToggleSign}>±</button>
          <button type="button" className={styles.opKey} aria-label="Add" onClick={() => appendOperator("+")}>+</button>
        </div>

        <button type="button" className={styles.equalsKey} aria-label="Equals" onClick={evaluate}>
          =
        </button>
      </div>
    </>
  );

  if (isMobile) {
    return (
      <MobileCalculatorDialog
        titleId={titleId}
        mode={mode}
        onClose={handleClose}
        onKeyDown={handleKeyDown}
      >
        {calculatorBody}
      </MobileCalculatorDialog>
    );
  }

  return (
    <div
      ref={rootRef}
      className={styles.popover + (dragging ? " " + styles.dragging : "")}
      style={popoverStyle}
      role="dialog"
      aria-labelledby={titleId}
      aria-modal="false"
      data-exam-calculator="true"
      data-calculator-mode={mode}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {calculatorBody}
    </div>
  );
}
