"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Calculator, Check, ChevronDown, CircleAlert, Info } from "lucide-react";
import {
  calculationScenarios,
  checkPracticeAnswer,
  draftPracticeQuestion,
  emptyPracticeInputs,
  practiceHints,
  revealPracticeResult,
  revealPracticeSubstitutions,
  type CalculationEngine,
  type PracticeCheck,
  type PracticeEntry,
  type PracticeErrors,
  type PracticeInputs,
} from "@/lib/chat/calculation-practice";
import styles from "./CalculationPractice.module.css";

type Feedback = Exclude<PracticeCheck, { status: "invalid" }>;
type Outcome = {
  errors: PracticeErrors;
  feedback?: Feedback;
  substitutions?: string[];
  solution?: { rounding: string; result: string };
  notice?: string;
};

const blank: Outcome = { errors: {} };

let enginePromise: Promise<CalculationEngine> | null = null;

/** Loads the shared engine on demand so decimal.js stays in its deferred client chunk. */
function loadCalculationEngine(): Promise<CalculationEngine> {
  if (import.meta.env.SSR) return Promise.reject(new Error("Calculation checker runs in the browser."));
  enginePromise ??= import("@/lib/finals/calculation-templates").then(
    (engine) => engine.evaluateCalculation,
    (error: unknown) => {
      enginePromise = null;
      throw error;
    },
  );
  return enginePromise;
}

function EntryField({ id, label, entry, units, valueError, unitError, onChange }: {
  id: string;
  label: string;
  entry: PracticeEntry;
  units: readonly string[];
  valueError?: string;
  unitError?: string;
  onChange: (patch: Partial<PracticeEntry>) => void;
}) {
  const unitId = `${id}.unit`;
  const fixed = units.length === 1;
  const describedBy = [valueError ? `${id}-error` : "", fixed ? `${id}-fixed` : ""].filter(Boolean).join(" ");
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>{label}</label>
      <div className={styles.entry}>
        <input
          id={id}
          className={styles.input}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={entry.value}
          aria-invalid={valueError ? true : undefined}
          aria-describedby={describedBy || undefined}
          onChange={(event) => onChange({ value: event.target.value })}
        />
        {fixed ? (
          <span id={`${id}-fixed`} className={styles.fixedUnit}>{units[0]}</span>
        ) : (
          <select
            id={unitId}
            className={styles.unit}
            aria-label={`${label} unit`}
            value={entry.unit}
            aria-invalid={unitError ? true : undefined}
            aria-describedby={unitError ? `${unitId}-error` : undefined}
            onChange={(event) => onChange({ unit: event.target.value })}
          >
            {units.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        )}
      </div>
      {valueError && <p id={`${id}-error`} className={styles.error}>{valueError}</p>}
      {unitError && <p id={`${unitId}-error`} className={styles.error}>{unitError}</p>}
    </div>
  );
}

export function CalculationPractice({ onAsk, busy }: { onAsk: (prompt: string) => void; busy: boolean }) {
  const baseId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const revision = useRef(0);
  const engineRef = useRef<CalculationEngine | null>(null);
  const [scenarioId, setScenarioId] = useState(calculationScenarios[0].id);
  const scenario = calculationScenarios.find((item) => item.id === scenarioId) ?? calculationScenarios[0];
  const [inputs, setInputs] = useState<PracticeInputs>(() => emptyPracticeInputs(scenario));
  const [answer, setAnswer] = useState<PracticeEntry>({ value: "", unit: scenario.answerUnit });
  const [hintCount, setHintCount] = useState(0);
  const [outcome, setOutcome] = useState<Outcome>(blank);
  const [pending, setPending] = useState(false);

  const idFor = (key: string) => `${baseId}-${key}`;
  const hints = practiceHints(scenario.id, hintCount);

  function reset(next: Outcome = blank) {
    revision.current += 1;
    setPending(false);
    setOutcome(next);
  }

  function selectScenario(id: string) {
    const next = calculationScenarios.find((item) => item.id === id);
    if (!next) return;
    setScenarioId(next.id);
    setInputs(emptyPracticeInputs(next));
    setAnswer({ value: "", unit: next.answerUnit });
    setHintCount(0);
    reset();
  }

  function editInput(key: string, patch: Partial<PracticeEntry>) {
    setInputs((current) => ({ ...current, [key]: { ...current[key], ...patch } }));
    reset();
  }

  function editAnswer(patch: Partial<PracticeEntry>) {
    setAnswer((current) => ({ ...current, ...patch }));
    reset({ errors: {}, substitutions: outcome.substitutions, solution: outcome.solution });
  }

  function showErrors(errors: PracticeErrors) {
    setOutcome({ errors });
    const first = Object.keys(errors).find((key) => key !== "form");
    if (first) formRef.current?.ownerDocument.getElementById(idFor(first))?.focus();
  }

  async function withEngine(run: (engine: CalculationEngine) => void) {
    if (pending) return;
    const started = ++revision.current;
    if (engineRef.current) {
      run(engineRef.current);
      return;
    }
    setPending(true);
    try {
      const engine = await loadCalculationEngine();
      engineRef.current = engine;
      if (revision.current !== started) return;
      run(engine);
    } catch {
      if (revision.current === started) {
        setOutcome({ errors: { form: "The calculation checker could not load. Try again." } });
      }
    } finally {
      if (revision.current === started) setPending(false);
    }
  }

  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void withEngine((engine) => {
      const result = checkPracticeAnswer(engine, scenario.id, inputs, answer);
      if (result.status === "invalid") showErrors(result.errors);
      else setOutcome((current) => ({ ...current, errors: {}, notice: undefined, feedback: result }));
    });
  }

  function showSubstitutions() {
    revision.current += 1;
    setPending(false);
    const result = revealPracticeSubstitutions(scenario.id, inputs);
    if (!result.ok) showErrors(result.errors);
    else setOutcome((current) => ({ ...current, errors: {}, notice: undefined, substitutions: result.steps }));
  }

  function showResult() {
    void withEngine((engine) => {
      const result = revealPracticeResult(engine, scenario.id, inputs);
      if (!result.ok) showErrors(result.errors);
      else setOutcome((current) => ({ ...current, errors: {}, notice: undefined, solution: { rounding: result.rounding, result: result.result } }));
    });
  }

  function draft() {
    if (busy) return;
    revision.current += 1;
    setPending(false);
    const result = draftPracticeQuestion(scenario.id, inputs, outcome.feedback && outcome.feedback.status !== "correct" ? answer : undefined);
    if (!result.ok) {
      showErrors(result.errors);
      return;
    }
    onAsk(result.prompt);
    setOutcome((current) => ({ ...current, errors: {}, notice: "Question drafted for chat." }));
    const details = formRef.current?.closest("details");
    if (details) details.open = false;
  }

  const errorCount = Object.keys(outcome.errors).length;
  const feedback = outcome.feedback;

  return (
    <details className={styles.worksheet}>
      <summary className={styles.summary}>
        <Calculator size={16} className={styles.icon} aria-hidden="true" />
        <span className={styles.summaryText}>Check a calculation</span>
        <ChevronDown size={16} className={styles.chevron} aria-hidden="true" />
      </summary>
      <form ref={formRef} className={styles.panel} noValidate autoComplete="off" onSubmit={check} aria-label="Calculation self-check">
        <p className={styles.note}>Educational PK practice only. Not for patient care. This worksheet is not saved.</p>
        <div className={styles.field}>
          <label className={styles.label} htmlFor={idFor("scenario")}>Calculation</label>
          <select id={idFor("scenario")} className={styles.select} value={scenario.id} onChange={(event) => selectScenario(event.target.value)}>
            {calculationScenarios.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </div>
        <p className={styles.task}>{scenario.task}</p>
        <fieldset className={styles.group}>
          <legend className={styles.legend}>Given values</legend>
          <div className={styles.grid}>
            {scenario.fields.map((item) => (
              <EntryField
                key={item.id}
                id={idFor(item.id)}
                label={item.label}
                entry={inputs[item.id]}
                units={item.units.map((option) => option.unit)}
                valueError={outcome.errors[item.id]}
                unitError={outcome.errors[`${item.id}.unit`]}
                onChange={(patch) => editInput(item.id, patch)}
              />
            ))}
          </div>
        </fieldset>
        <div className={styles.answerRow}>
          <EntryField
            id={idFor("answer")}
            label="Your answer"
            entry={answer}
            units={scenario.answerUnits}
            valueError={outcome.errors.answer}
            unitError={outcome.errors["answer.unit"]}
            onChange={(patch) => editAnswer(patch)}
          />
          <button type="submit" className={styles.primary} aria-disabled={pending}>Check answer</button>
        </div>

        <div className={styles.status} role="status" aria-live="polite">
          {pending && <p className={styles.note}>Loading the calculation checker…</p>}
          {outcome.errors.form && <p className={styles.feedback} data-tone="danger"><CircleAlert size={16} aria-hidden="true" />{outcome.errors.form}</p>}
          {!outcome.errors.form && errorCount > 0 && (
            <p className={styles.feedback} data-tone="danger">
              <CircleAlert size={16} aria-hidden="true" />
              Fix {errorCount === 1 ? "the highlighted field" : `the ${errorCount} highlighted fields`}.
            </p>
          )}
          {feedback && (
            <p className={styles.feedback} data-tone={feedback.status === "correct" ? "good" : feedback.status === "rounding" ? "caution" : "danger"}>
              {feedback.status === "correct" ? <Check size={16} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />}
              {feedback.message}
            </p>
          )}
          {outcome.notice && <p className={styles.feedback} data-tone="info"><Info size={16} aria-hidden="true" />{outcome.notice}</p>}
        </div>

        <div className={styles.actions}>
          <button
            type="button"
            className={styles.secondary}
            aria-disabled={hintCount >= scenario.hints.length}
            aria-controls={idFor("help")}
            onClick={() => setHintCount((count) => Math.min(count + 1, scenario.hints.length))}
          >
            {hintCount === 0 ? "Show hint" : hintCount < scenario.hints.length ? "Show next hint" : "All hints shown"}
          </button>
          <button type="button" className={styles.secondary} aria-controls={idFor("help")} onClick={showSubstitutions}>Reveal substitutions</button>
          <button type="button" className={styles.secondary} aria-controls={idFor("help")} aria-disabled={pending} onClick={showResult}>Reveal result</button>
          <button type="button" className={styles.secondary} disabled={busy} onClick={draft}>
            {feedback && feedback.status !== "correct" ? "Ask tutor about my answer" : "Ask tutor"}
          </button>
        </div>
        {busy && <p className={styles.note}>You can draft a question when the current reply finishes.</p>}

        <div id={idFor("help")} className={styles.help} aria-live="polite">
          {hints.length > 0 && (
            <ol className={styles.steps} aria-label="Hints">
              {hints.map((hint) => <li key={hint}>{hint}</li>)}
            </ol>
          )}
          {outcome.substitutions && (
            <div>
              <p className={styles.helpTitle}>Substitutions</p>
              {outcome.substitutions.map((step) => <p key={step} className={styles.math}>{step}</p>)}
            </div>
          )}
          {outcome.solution && (
            <div>
              <p className={styles.helpTitle}>Result</p>
              <p className={styles.math}>{outcome.solution.result}</p>
              <p className={styles.note}>{outcome.solution.rounding}</p>
            </div>
          )}
        </div>
      </form>
    </details>
  );
}
