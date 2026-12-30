import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_AUTO_READ,
  DEFAULT_SPEECH_RATE,
  SPEECH_RATES,
  chunkSpeechText,
  formatSpeechRate,
  isSpeechRate,
  loadAutoRead,
  loadSpeechRate,
  saveAutoRead,
  saveSpeechRate,
  stripMarkdownForSpeech,
  subscribeAutoRead,
  subscribeSpeechRate,
} from "../lib/finals/speech-text";
import {
  createSpeechPlaybackController,
  isSpeechSynthesisSupported,
  type SpeechPlaybackSnapshot,
  type SpeechRuntime,
  type SpeechUtteranceLike,
} from "../components/finals/useSpeechPlayback";

const root = process.cwd();

// 1. Markdown & citation stripping
{
  const raw = [
    "## Vancomycin Stewardship [S1]",
    "",
    "- **Mechanism**: Binds `D-Ala-D-Ala` terminals of peptidoglycan precursors [1].",
    "- Major toxicities: *nephrotoxicity* (especially with piperacillin-tazobactam) [S2, S3] and [infusion reaction](https://example.com/vanco).",
    "",
    "> Target $AUC/MIC$ of 400–600 mg·h/L.",
    "",
    "```text",
    "Monitor SCr daily",
    "```",
  ].join("\n");

  const stripped = stripMarkdownForSpeech(raw);
  assert.equal(stripped.includes("[S1]"), false, "citation [S1] must be stripped");
  assert.equal(stripped.includes("[1]"), false, "numeric citation [1] must be stripped");
  assert.equal(stripped.includes("[S2, S3]"), false, "multi-citation must be stripped");
  assert.equal(stripped.includes("##"), false, "markdown headings must be stripped");
  assert.equal(stripped.includes("**"), false, "bold markers must be stripped");
  assert.equal(stripped.includes("https://"), false, "link URLs must be stripped");
  assert.equal(stripped.includes("`"), false, "code fences/backticks must be stripped");
  assert.equal(stripped.includes("$"), false, "math delimiters must be stripped");
  assert.ok(stripped.includes("D-Ala-D-Ala"), "hyphenated drug terms must stay intact");
  assert.ok(
    stripped.includes("piperacillin-tazobactam"),
    "hyphenated drug names must stay intact",
  );
  assert.ok(stripped.includes("infusion reaction"), "link labels must be preserved");
  assert.ok(stripped.includes("Monitor SCr daily"), "code block text must be preserved");
  assert.equal(/\s{2,}/.test(stripped), false, "extra whitespace must be collapsed");
  assert.equal(stripMarkdownForSpeech("   "), "");
}

// 2. Sentence-boundary chunking
{
  const longGuide = [
    "Vancomycin is a glycopeptide antibiotic that inhibits bacterial cell wall synthesis by binding D-Ala-D-Ala terminals.",
    "Therapeutic drug monitoring targets an AUC to MIC ratio between 400 and 600 to maximize efficacy against MRSA.",
    "Concomitant piperacillin-tazobactam significantly increases the risk of acute kidney injury compared with cefepime.",
    "Infusion should occur over at least 60 minutes per gram to minimize histamine-mediated flushing reactions.",
  ].join(" ");

  const chunks = chunkSpeechText(longGuide, 160);
  assert.ok(chunks.length >= 3, `Expected >= 3 chunks for long guide, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(
      chunk.length <= 160,
      `Expected chunk length <= 160, got ${chunk.length}: ${chunk}`,
    );
  }
  assert.equal(chunks.join(" "), longGuide, "rejoined chunks must preserve full text");

  // Single overlong sentence without periods falls back to clause/word splitting
  const overlong =
    "Antimicrobial stewardship requires rapid de-escalation, renal dose adjustment, culture-directed therapy, and careful monitoring of serum creatinine across every inpatient shift";
  const overlongChunks = chunkSpeechText(overlong, 70);
  assert.ok(overlongChunks.length >= 3, "overlong sentence must split cleanly");
  for (const chunk of overlongChunks) {
    assert.ok(chunk.length <= 70, `Expected overlong chunk <= 70, got ${chunk.length}`);
  }
  assert.deepEqual(chunkSpeechText("   "), [], "empty text returns empty chunk list");
}

// 3. Rate helpers & SSR fallback when window is undefined
{
  assert.deepEqual([...SPEECH_RATES], [0.85, 1, 1.25, 1.5]);
  assert.equal(isSpeechRate(0.85), true);
  assert.equal(isSpeechRate(1), true);
  assert.equal(isSpeechRate(1.25), true);
  assert.equal(isSpeechRate(1.5), true);
  assert.equal(isSpeechRate(2), false);
  assert.equal(isSpeechRate("1"), false);
  assert.equal(formatSpeechRate(1.25), "1.25x");

  assert.equal(typeof window, "undefined", "node verification starts without window");
  assert.equal(isSpeechSynthesisSupported(), false, "SSR must report speech unsupported");
  assert.equal(loadSpeechRate(), DEFAULT_SPEECH_RATE);
  assert.equal(loadAutoRead(), DEFAULT_AUTO_READ);
  saveSpeechRate(1.5); // no-op in SSR
  saveAutoRead(true); // no-op in SSR
  const unsubRate = subscribeSpeechRate(() => {});
  const unsubAuto = subscribeAutoRead(() => {});
  unsubRate();
  unsubAuto();
}

// 4. localStorage persistence & storage error fallback
{
  const store = new Map<string, string>();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let shouldThrow = false;

  const mockWindow = {
    localStorage: {
      getItem(key: string) {
        if (shouldThrow) throw new Error("SecurityError: storage blocked");
        return store.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (shouldThrow) throw new Error("QuotaExceededError");
        store.set(key, value);
      },
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: { type: string }) {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event);
      }
      return true;
    },
  };

  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = mockWindow;
  try {
    let rateNotifications = 0;
    let autoNotifications = 0;
    const unsubRate = subscribeSpeechRate(() => {
      rateNotifications += 1;
    });
    const unsubAuto = subscribeAutoRead(() => {
      autoNotifications += 1;
    });

    assert.equal(loadSpeechRate(), 1);
    assert.equal(loadAutoRead(), false);

    saveSpeechRate(1.25);
    assert.equal(loadSpeechRate(), 1.25);
    assert.equal(rateNotifications, 1);

    saveAutoRead(true);
    assert.equal(loadAutoRead(), true);
    assert.equal(autoNotifications, 1);

    // Invalid persisted values fall back to defaults
    store.set("oucop-finals-speech-rate", "9.9");
    store.set("oucop-finals-speech-auto-read", "invalid");
    assert.equal(loadSpeechRate(), DEFAULT_SPEECH_RATE);
    assert.equal(loadAutoRead(), DEFAULT_AUTO_READ);

    // Storage errors fall back safely without throwing
    shouldThrow = true;
    assert.equal(loadSpeechRate(), DEFAULT_SPEECH_RATE);
    assert.equal(loadAutoRead(), DEFAULT_AUTO_READ);
    assert.doesNotThrow(() => saveSpeechRate(1.5));
    assert.doesNotThrow(() => saveAutoRead(true));

    unsubRate();
    unsubAuto();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
}

// 5. Playback controller: chunking, pause/resume, rate-change restart, error, card switch & unmount cancel
{
  const spoken: SpeechUtteranceLike[] = [];
  let cancelCount = 0;
  let pauseCount = 0;
  let resumeCount = 0;
  const states: SpeechPlaybackSnapshot[] = [];

  const mockRuntime: SpeechRuntime = {
    synthesis: {
      speak(utterance) {
        spoken.push(utterance);
      },
      cancel() {
        cancelCount += 1;
      },
      pause() {
        pauseCount += 1;
      },
      resume() {
        resumeCount += 1;
      },
    },
    createUtterance(text) {
      return { text, rate: 1, onend: null, onerror: null };
    },
  };

  const controller = createSpeechPlaybackController({
    getRuntime: () => mockRuntime,
    initialRate: 1,
    onStateChange: (next) => states.push(next),
  });

  // Speak multi-chunk text
  const twoChunkText = `${"Vancomycin inhibits cell wall synthesis by binding D-Ala-D-Ala. ".repeat(3)}Monitor renal function closely.`;
  controller.toggle("guide:g1", twoChunkText);
  assert.equal(controller.getState().status, "speaking");
  assert.equal(controller.getState().activeId, "guide:g1");
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].rate, 1);

  // Pause and resume on same id
  controller.toggle("guide:g1", twoChunkText);
  assert.equal(controller.getState().status, "paused");
  assert.equal(pauseCount, 1);

  controller.toggle("guide:g1", twoChunkText);
  assert.equal(controller.getState().status, "speaking");
  assert.equal(resumeCount, 1);

  // Changing rate while speaking cancels and restarts active chunk at new rate
  const cancelsBeforeRate = cancelCount;
  const firstUtterance = spoken[0];
  controller.setRate(1.5);
  assert.equal(cancelCount, cancelsBeforeRate + 1, "rate change must cancel active utterance");
  assert.equal(spoken.length, 2, "rate change must restart active chunk");
  assert.equal(spoken[1].rate, 1.5, "restarted chunk must use new rate");
  assert.equal(spoken[1].text, firstUtterance.text, "restarted chunk must match active chunk");

  // Stale onend from canceled utterance must be ignored
  firstUtterance.onend?.({});
  assert.equal(spoken.length, 2, "stale onend must not advance chunks");

  // Active utterance onend advances to second chunk, then finishes to idle
  spoken[1].onend?.({});
  assert.equal(spoken.length, 3, "active onend must speak next chunk");
  assert.equal(spoken[2].rate, 1.5);
  spoken[2].onend?.({});
  assert.equal(controller.getState().status, "idle");
  assert.equal(controller.getState().activeId, null);

  // Card switch cancels previous card speech
  controller.speak("card:c1", "First card prompt");
  const card1Utterance = spoken[spoken.length - 1];
  const cancelsBeforeSwitch = cancelCount;
  controller.stop();
  assert.equal(cancelCount, cancelsBeforeSwitch + 1, "card switch stop must cancel synthesis");
  assert.equal(controller.getState().status, "idle");
  card1Utterance.onend?.({});
  assert.equal(controller.getState().status, "idle");

  // Error cancels and resets to idle
  controller.speak("card:c2", "Second card prompt");
  const card2Utterance = spoken[spoken.length - 1];
  const cancelsBeforeError = cancelCount;
  card2Utterance.onerror?.({});
  assert.equal(cancelCount, cancelsBeforeError + 1, "onerror must cancel synthesis");
  assert.equal(controller.getState().status, "idle");

  // Unmount dispose cancels active playback
  controller.speak("card:c3", "Third card prompt");
  const cancelsBeforeDispose = cancelCount;
  controller.dispose();
  assert.equal(cancelCount, cancelsBeforeDispose + 1, "dispose on unmount must cancel synthesis");
  assert.equal(controller.getState().status, "idle");
  assert.ok(states.length > 0);
}

// 6. SSR fallback: StudyDesk hides read-aloud controls when speechSynthesis is unavailable
{
  const styleStubHook = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "next/navigation") {
        return { url: "stub:next/navigation", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "stub:next/navigation") {
        return {
          format: "module",
          source:
            "export const useRouter = () => ({ push() {}, replace() {}, prefetch() {}, back() {}, forward() {}, refresh() {} });",
          shortCircuit: true,
        };
      }
      if (url.endsWith(".css")) {
        return {
          format: "module",
          source: "export default new Proxy({}, { get: (_target, key) => String(key) });",
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const studyDeskMod = await import(
      pathToFileURL(path.join(root, "components/finals/StudyDesk.tsx")).href
    );
    const StudyDesk = studyDeskMod.default;
    const html = renderToStaticMarkup(
      React.createElement(StudyDesk, {
        course: "pharmacology-iii",
        coverage: [],
        misses: [],
        study: {
          items: [
            {
              id: "card-1",
              kind: "card",
              title: "What is the mechanism of vancomycin?",
              body: "Binds D-Ala-D-Ala.",
              updatedAt: 1,
            },
            {
              id: "guide-1",
              kind: "guide",
              title: "Antimicrobial Stewardship Summary",
              body: "AUC/MIC target is 400 to 600.",
              updatedAt: 1,
            },
          ],
          ready: true,
          loading: false,
          saving: false,
          retryableError: null,
          save: () => true,
          patch: () => true,
          remove: () => true,
          retry: () => {},
        },
        clock: 1000,
      }),
    );
    assert.equal(
      html.includes("Read aloud"),
      false,
      "SSR StudyDesk must hide Read aloud controls when speechSynthesis is unavailable",
    );
    assert.equal(
      html.includes("Auto-read card"),
      false,
      "SSR StudyDesk must hide Auto-read card toggle when speechSynthesis is unavailable",
    );
    assert.equal(
      html.includes("R to read aloud"),
      false,
      "SSR StudyDesk must omit R shortcut hint when speechSynthesis is unavailable",
    );
  } finally {
    styleStubHook.deregister();
  }
}

// 7. Static wiring invariants in StudyDesk.tsx & StudyDesk.module.css
{
  const deskSource = fs.readFileSync(
    path.join(root, "components/finals/StudyDesk.tsx"),
    "utf8",
  );
  const cssSource = fs.readFileSync(
    path.join(root, "components/finals/StudyDesk.module.css"),
    "utf8",
  );

  assert.ok(deskSource.includes("useSpeechPlayback"), "StudyDesk must use useSpeechPlayback");
  assert.ok(deskSource.includes("aria-keyshortcuts=\"r\""), "Read aloud button must declare R shortcut");
  assert.ok(deskSource.includes("Auto-read card"), "StudyDesk must include Auto-read card toggle");
  assert.ok(deskSource.includes("Playback speed"), "StudyDesk must include Playback speed group");
  assert.ok(
    deskSource.includes("activeSpeechId?.startsWith('card:')"),
    "StudyDesk must cancel card speech on card switch or section close",
  );
  assert.ok(
    deskSource.includes("activeSpeechId === `guide:${deleteTarget.id}`"),
    "StudyDesk must cancel guide speech when deleting an active guide",
  );
  assert.ok(cssSource.includes(".speechBar"), "StudyDesk.module.css must define .speechBar");
  assert.ok(
    cssSource.includes("min-height: var(--target-min, 2.75rem)"),
    "Speech controls must preserve 44px minimum touch targets",
  );
}

console.log("verify-speech-playback: all checks passed");
