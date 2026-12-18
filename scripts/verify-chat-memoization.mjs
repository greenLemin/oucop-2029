import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>ChatDesk Memoization Harness</title>
    <style>
      body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #fff; color: #111; }
      #root { height: 100vh; display: flex; flex-direction: column; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@chat-memo-harness"></script>
  </body>
</html>
`;

const HARNESS_ENTRY = `
import React from "react";
import { createRoot } from "react-dom/client";
import { ChatDesk } from "/components/chat/ChatDesk.tsx";

window.__profilerCounts = Object.create(null);
window.__recordProfile = (id, phase) => {
  if (phase === "update") {
    window.__profilerCounts[id] = (window.__profilerCounts[id] || 0) + 1;
  }
};
window.__resetProfile = () => {
  window.__profilerCounts = Object.create(null);
};

// Build 20 historical assistant messages with Markdown, KaTeX math, fenced code blocks, and inline citations.
const historicalMessages = [];
const branches = [
  { id: "u-1", parentId: null, role: "user", text: "Explain renal clearance and half-life." },
  { id: "u-1-alt", parentId: null, role: "user", text: "Alternate prompt version." },
];
historicalMessages.push({
  id: "u-1",
  parentId: null,
  role: "user",
  text: "Explain renal clearance and half-life.",
});

for (let i = 1; i <= 20; i++) {
  historicalMessages.push({
    id: \`hist-a-\${i}\`,
    parentId: i === 1 ? "u-1" : \`hist-a-\${i - 1}\`,
    role: "assistant",
    status: "complete",
    quizEligible: true,
    text: [
      \`### Concept \${i}: First-Order Elimination [S1]\`,
      \`For drug \${i}, elimination rate constant is $k_e = \\\\frac{CL}{V_d}$ and half-life is $t_{1/2} = \\\\frac{0.693}{k_e}$.\`,
      "",
      "\`\`\`ts",
      \`export function halfLife\${i}(cl: number, vd: number) {\`,
      "  return (0.693 * vd) / cl;",
      "}",
      "\`\`\`",
    ].join("\\n"),
    citations: [
      {
        id: "S1",
        label: \`PK Lecture \${i} · p. \${i + 2} (#page=\${i + 2})\`,
        href: \`/api/finals/courses/pharmacokinetics/sources/doc-\${i}?page=\${i + 2}\`,
        excerpt: \`Clearance and volume of distribution govern half-life in lecture \${i}.\`,
      },
    ],
  });
}

historicalMessages.push({
  id: "quiz-a-1",
  parentId: "hist-a-20",
  role: "assistant",
  status: "complete",
  text: "Practice quiz on half-life.",
  quiz: {
    id: "quiz-1",
    title: "PK Half-Life Check",
    questions: [
      {
        id: "q1",
        prompt: "How does doubling $V_d$ affect $t_{1/2}$ at constant $CL$?",
        choices: ["Halves $t_{1/2}$", "Doubles $t_{1/2}$"],
      },
      {
        id: "q2",
        prompt: "How does doubling $CL$ affect $t_{1/2}$ at constant $V_d$?",
        choices: ["Halves $t_{1/2}$", "No change to $t_{1/2}$"],
      },
    ],
  },
});

const checkpoints = [
  {
    id: "cp-1",
    messageId: "hist-a-5",
    summary: "Summary of earlier pharmacokinetic concepts.",
    inputTokens: 1200,
    createdAt: "2026-12-17T00:00:00Z",
  },
];

let threadMessages = [...historicalMessages];
window.__requests = [];

let releaseStreamChunks = null;
let streamChunksDone = null;
let releaseStreamDone = null;

window.__streamControl = {
  waitForStart: null,
  releaseChunks: () => releaseStreamChunks && releaseStreamChunks(),
  waitForChunksFlushed: () => streamChunksDone,
  releaseDone: () => releaseStreamDone && releaseStreamDone(),
};

let resolveStart = null;
window.__streamControl.waitForStart = new Promise((r) => { resolveStart = r; });

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init && init.method) || "GET";
  const body = init && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  window.__requests.push({ url, method, body });

  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  if (url.includes("/study?")) {
    return json({ account: null, items: [], next: "" });
  }
  if (url.endsWith("/models")) {
    return json({
      models: [
        {
          key: "test-model",
          label: "Test Tutor Model",
          efforts: ["off", "low", "medium"],
          defaultEffort: "off",
          context: 128000,
          status: "verified",
        },
      ],
    });
  }
  if (url.endsWith("/sources")) return json({ sources: [] });
  if (url.endsWith("/skills")) return json({ skills: [] });
  if (url.includes("/threads?q=")) {
    return json({
      threads: [
        {
          id: "t-memo",
          title: "Pharmacokinetics Review",
          updatedAt: "2026-12-17T00:00:00Z",
        },
      ],
    });
  }
  if (url.endsWith("/threads/t-memo") && method === "GET") {
    return json({
      thread: {
        id: "t-memo",
        title: "Pharmacokinetics Review",
        updatedAt: "2026-12-17T00:00:00Z",
      },
      messages: threadMessages,
      branches,
      checkpoints,
      older: false,
      attachments: [],
    });
  }
  if (url.endsWith("/threads/t-memo") && method === "PATCH") {
    return json({});
  }
  if (url.includes("/quizzes/quiz-1/attempts") && method === "POST") {
    threadMessages = threadMessages.map((m) =>
      m.id === "quiz-a-1"
        ? {
            ...m,
            quiz: {
              ...m.quiz,
              attempt: {
                answers: body.answers,
                score: 2,
                total: 2,
                results: [
                  { id: "q1", correct: true, answer: 1, rationale: "Half-life is proportional to Vd." },
                  { id: "q2", correct: true, answer: 0, rationale: "Half-life is inversely proportional to CL." },
                ],
              },
            },
          }
        : m,
    );
    return json({});
  }
  if (url.endsWith("/threads/t-memo/runs") && method === "POST") {
    const encoder = new TextEncoder();
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let resolveChunksFlushed = null;
    streamChunksDone = new Promise((r) => { resolveChunksFlushed = r; });

    const stream = new ReadableStream({
      async start(controller) {
        const sendEvent = (event, data) => {
          controller.enqueue(encoder.encode(\`event: \${event}\\ndata: \${JSON.stringify(data)}\\n\\n\`));
        };
        sendEvent("start", {
          runId: "run-1",
          userId: "u-stream",
          assistantId: "a-stream",
        });
        await wait(40);
        if (resolveStart) resolveStart();
        await new Promise((r) => { releaseStreamChunks = r; });

        for (let r = 1; r <= 10; r++) {
          sendEvent("reasoning", {
            summary: r > 5,
            text: \`Reasoning step \${r}. \`,
          });
          await wait(12);
        }

        let acc = "";
        for (let d = 1; d <= 20; d++) {
          const piece = \`token\${d} \`;
          acc += piece;
          sendEvent("delta", { text: piece });
          await wait(12);
        }

        await wait(40);
        if (resolveChunksFlushed) resolveChunksFlushed();

        await new Promise((r) => { releaseStreamDone = r; });
        const finalMsg = {
          id: "a-stream",
          parentId: "u-stream",
          role: "assistant",
          status: "complete",
          text: acc.trim(),
          reasoning: "Reasoning complete.",
        };
        threadMessages = [
          ...threadMessages,
          { id: "u-stream", parentId: "quiz-a-1", role: "user", text: body.text || "stream test" },
          finalMsg,
        ];
        sendEvent("done", { message: finalMsg });
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }
  return originalFetch(input, init);
};

const tutor = {
  id: "pharmacokinetics",
  title: "Pharmacokinetics",
  signedIn: false,
  thread: "t-memo",
  objectives: [],
};

const rootEl = document.getElementById("root");
createRoot(rootEl).render(React.createElement(ChatDesk, { owner: false, tutor }));
`;

function profilerInstrumentPlugin() {
  return {
    name: "chat-memo-profiler-instrument",
    enforce: "pre",
    resolveId(id) {
      if (id === "/@chat-memo-harness") return "\0chat-memo-harness.tsx";
      return null;
    },
    load(id) {
      if (id === "\0chat-memo-harness.tsx") return HARNESS_ENTRY;
      return null;
    },
    transform(code, id) {
      if (!id.endsWith("components/chat/ChatMessageList.tsx")) return null;
      let out = `import { Profiler as __ReactProfiler } from "react";\n` + code;

      // Wrap QuizText return body inside memo
      out = out.replace(
        `const QuizText = memo(function QuizText({ text }: { text: string }) {\n  return (`,
        `const QuizText = memo(function QuizText({ text }: { text: string }) {\n  return (<__ReactProfiler id="QuizText" onRender={(id, phase) => (window as any).__recordProfile?.(id, phase)}>`,
      );
      out = out.replace(
        `    </ReactMarkdown>\n  );\n});`,
        `    </ReactMarkdown></__ReactProfiler>\n  );\n});`,
      );

      // Wrap AssistantMarkdown return body inside memo
      out = out.replace(
        `  return (\n    <div className="chat-markdown">`,
        `  return (<__ReactProfiler id="AssistantMarkdown" onRender={(id, phase) => (window as any).__recordProfile?.(id, phase)}>\n    <div className="chat-markdown">`,
      );
      out = out.replace(
        `    </div>\n  );\n});\n\nfunction CopyButton`,
        `    </div></__ReactProfiler>\n  );\n});\n\nfunction CopyButton`,
      );

      // Wrap MessageRow user and assistant returns inside memo
      out = out.replace(
        `  if (m.role === "user") {\n    return (\n      <article className="chat-turn is-user">`,
        `  if (m.role === "user") {\n    return (<__ReactProfiler id={"MessageRow:" + m.id} onRender={(id, phase) => (window as any).__recordProfile?.(id, phase)}>\n      <article className="chat-turn is-user">`,
      );
      out = out.replace(
        `      </article>\n    );\n  }\n\n  return (\n    <article className="chat-turn is-assistant">`,
        `      </article></__ReactProfiler>\n    );\n  }\n\n  return (<__ReactProfiler id={"MessageRow:" + m.id} onRender={(id, phase) => (window as any).__recordProfile?.(id, phase)}>\n    <article className="chat-turn is-assistant">`,
      );
      out = out.replace(
        `    </article>\n  );\n});\n\nexport const ChatMessageList`,
        `    </article></__ReactProfiler>\n  );\n});\n\nexport const ChatMessageList`,
      );

      // Wrap ChatMessageList return body inside memo
      out = out.replace(
        `  return (\n    <div className="chat-scroll-region"`,
        `  return (<__ReactProfiler id="ChatMessageList" onRender={(id, phase) => (window as any).__recordProfile?.(id, phase)}>\n    <div className="chat-scroll-region"`,
      );
      out = out.replace(
        `    </div>\n  );\n});\n`,
        `    </div></__ReactProfiler>\n  );\n});\n`,
      );

      return { code: out, map: null };
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/" || req.url === "/index.html") {
          server
            .transformIndexHtml(req.url, HARNESS_HTML)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html");
              res.end(html);
            })
            .catch(next);
          return;
        }
        next();
      });
    },
  };
}

async function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === "Runtime.exceptionThrown") {
      console.error("PAGE EXCEPTION:", JSON.stringify(msg.params.exceptionDetails));
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      console.error("CONSOLE ERROR:", msg.params.args.map((a) => a.value ?? a.description).join(" "));
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  return {
    send(method, params = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    async evaluate(expression) {
      const res = await this.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const text =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "Browser evaluation error";
        throw new Error(text);
      }
      return res.result?.value;
    },
    close() {
      ws.close();
    },
  };
}

async function launchChrome() {
  const proc = spawn(
    "/usr/bin/google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("Chrome startup timeout:\n" + stderr)), 15000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}):\n${stderr}`));
    });
  });
  const baseUrl = wsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/browser\/.*$/, "");
  const targets = await (await fetch(`${baseUrl}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page");
  assert.ok(pageTarget?.webSocketDebuggerUrl, "Expected Chrome page target");
  const cdp = await createCdpClient(pageTarget.webSocketDebuggerUrl);
  return { proc, cdp };
}

async function main() {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "error",
    resolve: {
      alias: {
        "@": root,
      },
    },
    plugins: [profilerInstrumentPlugin(), react()],
    server: {
      port: 0,
      host: "127.0.0.1",
    },
  });

  let chrome;
  try {
    await server.listen();
    const address = server.httpServer.address();
    const url = `http://127.0.0.1:${address.port}/`;
    chrome = await launchChrome();
    const { cdp } = chrome;

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send("Page.navigate", { url });

    // Wait for all 20 historical assistant messages + quiz card to render
    await cdp.evaluate(`(async () => {
      for (let i = 0; i < 100; i++) {
        const rows = document.querySelectorAll(".chat-turn.is-assistant").length;
        const quiz = document.querySelector(".chat-quiz-card");
        const katex = document.querySelector(".katex");
        if (rows >= 21 && quiz && katex) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("Timed out waiting for ChatDesk to render 20 historical rows + quiz");
    })()`);

    // Capture screenshot for visual verification if requested via env or default /tmp path
    const screenshotPath = process.env.CHAT_MEMO_SCREENSHOT;
    if (screenshotPath) {
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(screenshotPath, Buffer.from(data, "base64"));
    }

    // 1. Simulate 10 keystrokes in ChatComposer
    const typingCounts = await cdp.evaluate(`(async () => {
      window.__resetProfile();
      const textarea = document.querySelector("textarea");
      if (!textarea) throw new Error("Composer textarea not found");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      let val = "";
      for (const ch of "HelloWorld") {
        val += ch;
        setter.call(textarea, val);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 30));
      return { value: textarea.value, counts: window.__profilerCounts };
    })()`);

    assert.equal(typingCounts.value, "HelloWorld", "Composer received all 10 keystrokes");
    assert.equal(
      typingCounts.counts["ChatMessageList"] || 0,
      0,
      `Expected 0 ChatMessageList renders during typing, got ${typingCounts.counts["ChatMessageList"]}`,
    );
    for (let i = 1; i <= 20; i++) {
      const key = `MessageRow:hist-a-${i}`;
      assert.equal(
        typingCounts.counts[key] || 0,
        0,
        `Expected 0 renders for ${key} during typing, got ${typingCounts.counts[key]}`,
      );
    }
    assert.equal(
      typingCounts.counts["AssistantMarkdown"] || 0,
      0,
      "Expected 0 AssistantMarkdown renders during typing",
    );

    // 2. Simulate 10 SSE reasoning updates + 20 SSE delta updates on the streaming row
    const streamingResult = await cdp.evaluate(`(async () => {
      const sendBtn = document.querySelector('button[aria-label="Send message"]');
      if (!sendBtn || sendBtn.disabled) throw new Error("Send button not ready");
      sendBtn.click();
      await window.__streamControl.waitForStart;
      // Reset profiler AFTER start event commits (so busy=true & new row are mounted)
      window.__resetProfile();
      window.__streamControl.releaseChunks();
      await window.__streamControl.waitForChunksFlushed();
      const duringStreamCounts = { ...window.__profilerCounts };
      const activeText = document.querySelector(".chat-turn.is-assistant:last-of-type")?.textContent || "";
      window.__streamControl.releaseDone();
      // Wait for stream completion (busy becomes false)
      for (let i = 0; i < 80; i++) {
        const stopBtn = document.querySelector('button[aria-label="Stop generating"]');
        if (!stopBtn) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      return { duringStreamCounts, activeText };
    })()`);

    for (let i = 1; i <= 20; i++) {
      const key = `MessageRow:hist-a-${i}`;
      assert.equal(
        streamingResult.duringStreamCounts[key] || 0,
        0,
        `Expected 0 renders for ${key} during 10 reasoning + 20 delta SSE updates, got ${streamingResult.duringStreamCounts[key]}`,
      );
    }
    assert.ok(
      (streamingResult.duringStreamCounts["MessageRow:a-stream"] || 0) >= 20,
      `Expected active streaming row to render >= 20 times, got ${streamingResult.duringStreamCounts["MessageRow:a-stream"]}`,
    );
    assert.ok(
      streamingResult.activeText.includes("token20"),
      "Streaming row rendered final delta token",
    );

    // 3. Quiz answer selection (no QuizText / historical row re-renders) + Quiz grading (no stale closure)
    const quizResult = await cdp.evaluate(`(async () => {
      window.__resetProfile();
      const q1Choice = document.querySelectorAll('input[type="radio"][name="q1"]')[1];
      const q2Choice = document.querySelectorAll('input[type="radio"][name="q2"]')[0];
      if (!q1Choice || !q2Choice) throw new Error("Quiz radio inputs not found");
      q1Choice.click();
      await new Promise((r) => setTimeout(r, 20));
      q2Choice.click();
      await new Promise((r) => setTimeout(r, 30));
      const countsAfterSelect = { ...window.__profilerCounts };
      const stored = JSON.parse(localStorage.getItem("p2.quiz.t-memo") || "{}");

      const submitBtn = document.querySelector(".chat-quiz-submit");
      if (!submitBtn || submitBtn.disabled) throw new Error("Check answers button not enabled");
      submitBtn.click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector(".chat-quiz-score")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const scoreText = document.querySelector(".chat-quiz-score")?.textContent || "";
      const gradeReq = window.__requests.find((r) => r.url.includes("/quizzes/quiz-1/attempts"));
      return { countsAfterSelect, stored, scoreText, gradeReq };
    })()`);

    assert.deepEqual(quizResult.stored, { q1: 1, q2: 0 }, "Quiz answers persisted to localStorage");
    assert.equal(
      quizResult.countsAfterSelect["QuizText"] || 0,
      0,
      `Expected 0 QuizText re-renders on quiz answer selection, got ${quizResult.countsAfterSelect["QuizText"]}`,
    );
    for (let i = 1; i <= 20; i++) {
      const key = `MessageRow:hist-a-${i}`;
      assert.equal(
        quizResult.countsAfterSelect[key] || 0,
        0,
        `Expected 0 renders for ${key} on quiz answer selection, got ${quizResult.countsAfterSelect[key]}`,
      );
    }
    assert.deepEqual(
      quizResult.gradeReq?.body?.answers,
      { q1: 1, q2: 0 },
      "onGradeQuiz submitted latest selected answers without stale closure",
    );
    assert.ok(quizResult.scoreText.includes("2 / 2"), "Quiz graded score rendered");

    // 4. Branch switching, message editing, inline citations, and SaveResponse
    const interactionResult = await cdp.evaluate(`(async () => {
      // Inline citations & code block copy button
      const citeLink = document.querySelector("a.chat-inline-cite");
      const copyCodeBtn = document.querySelector(".chat-code button");

      // Branch switching on u-1
      const branchBtns = document.querySelectorAll('.chat-turn.is-user button[aria-label="Next version"], .chat-turn.is-user button[aria-label="Previous version"]');
      const enabledBranchBtn = Array.from(branchBtns).find((b) => !b.disabled);
      if (!enabledBranchBtn) throw new Error("No enabled branch switch button found");
      enabledBranchBtn.click();
      await new Promise((r) => setTimeout(r, 50));
      const patchReq = window.__requests.find((r) => r.method === "PATCH" && r.url.endsWith("/threads/t-memo"));

      // Message editing on u-1
      const editBtn = document.querySelector('.chat-turn.is-user button[aria-label="Edit message"]');
      if (!editBtn) throw new Error("Edit button not found");
      editBtn.click();
      await new Promise((r) => setTimeout(r, 30));
      const editedText = document.querySelector("textarea")?.value || "";

      // SaveResponse: Show example + Save guide
      const showExampleBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Show example",
      );
      if (!showExampleBtn) throw new Error("Show example button not found");
      showExampleBtn.click();
      await new Promise((r) => setTimeout(r, 30));
      const followText = document.querySelector("textarea")?.value || "";

      const saveGuideBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Save guide",
      );
      if (!saveGuideBtn) throw new Error("Save guide button not found");
      saveGuideBtn.click();
      for (let i = 0; i < 60; i++) {
        const savedLink = Array.from(document.querySelectorAll("a")).find(
          (a) => a.textContent?.trim() === "Saved in Review",
        );
        if (savedLink) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const savedReviewLink = Array.from(document.querySelectorAll("a")).find(
        (a) => a.textContent?.trim() === "Saved in Review",
      );

      return {
        citeHref: citeLink?.getAttribute("href"),
        citeTarget: citeLink?.getAttribute("target"),
        copyCodeText: copyCodeBtn?.textContent?.trim(),
        patchBody: patchReq?.body,
        editedText,
        followText,
        savedReviewHref: savedReviewLink?.getAttribute("href"),
      };
    })()`);

    assert.ok(
      interactionResult.citeHref?.startsWith("/api/finals/courses/pharmacokinetics/sources/"),
      "Inline citation link href preserved",
    );
    assert.equal(interactionResult.citeTarget, "_blank", "Inline citation opens in new tab");
    assert.equal(interactionResult.copyCodeText, "Copy", "Code block copy button rendered");
    assert.equal(
      interactionResult.patchBody?.headId,
      "u-1-alt",
      "Branch switcher sent PATCH with sibling leaf headId",
    );
    assert.equal(
      interactionResult.editedText,
      "Explain renal clearance and half-life.",
      "Edit button populated composer with message text",
    );
    assert.equal(
      interactionResult.followText,
      "Show me a worked example using the same concept.",
      "SaveResponse Show example button populated composer",
    );
    assert.ok(
      interactionResult.savedReviewHref?.includes("?view=review"),
      "SaveResponse Save guide saved item and showed Saved in Review link",
    );

    console.log(
      "Chat memoization verification passed: 0 renders on 10 keystrokes, 0 historical row renders on 10 reasoning + 20 delta SSE chunks, 0 QuizText/historical renders on quiz selection, and all interactions verified.",
    );
  } finally {
    if (chrome) {
      chrome.cdp.close();
      chrome.proc.kill("SIGKILL");
    }
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
