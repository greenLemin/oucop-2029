# Study Chat and Tutor — implementation ledger

Base `7b2c8e71`. Both the private Study chat and the course Tutor use the same path: `components/chat/ChatDesk.tsx` → `lib/chat/actions.ts` → `lib/chat/runs.ts` → `lib/chat/retrieval.ts` and `lib/finals/corpus.ts` → `lib/chat/context.ts` → `lib/chat/provider.ts` → `lib/chat/store.ts`. `lib/finals/tutor-ai.ts` is only used by the admin diagnostic.

| Task | Agent | Owned files | Status | Verification | Remaining concerns |
| --- | --- | --- | --- | --- | --- |
| Turn intent, evidence packing, lecture scope, exam keys, prompts | Astra | `lib/chat/{runs,learning-turn,follow-up-prompts,evidence-pack,citation-check,retrieval,context,store,study}.ts`, `lib/finals/{corpus,premade}.ts` | Done | `verify:tutor-learning`, `verify:citation-sanitization`, `verify:narrow-corpus-retrieval` | Intent detection is rule-based; live model behavior unmeasured |
| Pharmacy search terms | Grok 4.7 High | `lib/finals/{evidence,pharmacy-terms}.ts`, `scripts/pharmacy-term-cases.ts` | Done | 51/51 variants, 0/28 false matches, 8/8 excerpts | Synthetic fixtures |
| Quiz integrity | Grok 4.7 High, refined by Astra | `lib/chat/quiz-check.ts`, `scripts/chat-quiz-cases.ts` | Done | `verify:quote-quality` | Model agreement is not proof of correctness |
| Calculation worksheet | Grok 4.7 High, refined by Astra | `components/chat/CalculationPractice*`, `lib/chat/calculation-practice.ts`, `scripts/calculation-practice-cases.ts` | Done | `verify:tutor-learning`, browser | Three PK templates only |
| Composer interactions | Composer 2.5, refined by Astra | `components/chat/{ChatComposer,ChatErrorBanner}.tsx`, `ChatComposer.module.css`, `composer-interaction.ts` | Done | `verify:chat-ui`, browser | Physical mobile keyboards not tested |
| Transcript, follow-ups, history, scrolling | Astra | `components/chat/{ChatDesk,ChatMessageList,ChatSidebar,StudyOptions}.tsx`, `study-suggestions.ts`, `chat.css` | Done | `verify:chat-ui`, browser journeys | History list shows the latest 200 threads |
| Independent review | Grok 4.7 High | Read-only | Done; 12 findings addressed | Regression cases added | — |
| Windows portability of checks | Astra | `scripts/verify-*`, `scripts/vite/course-data.ts` | Done | Full gate on Windows | — |

## Evaluation

- Offline: `node node_modules/tsx/dist/cli.mjs --import ./scripts/cloudflare-workers-shim.mjs scripts/verify-tutor-learning.ts`. Prints pass counts per dimension.
- Live protocol: `npx tsx --import ./scripts/cloudflare-workers-shim.mjs scripts/tutor-live-eval.ts` is a dry run. Add `--live` with `OU_LITELLM_API_KEY` and `TUTOR_EVAL_MODEL` to make one provider call per synthetic case. Screening is mechanical; a person must grade the saved responses.
- `scripts/verify-finals-rag.ts` covers the legacy tutor path. `scripts/verify-finals-rag-imported.mjs` needs local corpus indexes and exits successfully without them. `scripts/verify-workspace-retrieval.mjs` targets an obsolete R2 snapshot layout and does not currently run.
