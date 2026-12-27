import assert from "node:assert/strict";
import {
  acknowledgeGuestAIArtifact,
  acknowledgeGuestAIImports,
  acknowledgeGuestTutorChats,
  acknowledgeUnchangedGuestDrills,
  exportGuestMergeSnapshot,
  putGuestAI,
  remapGuestReviewSources,
  remapGuestTutorChats,
  startGuestAIExam,
  startGuestDrill,
  startGuestReview,
  updateGuestAttempt,
} from "../lib/finals/guest-store";
import type { Objective, Question } from "../lib/finals/types";

// Minimal in-memory IndexedDB shim implementing the subset used by lib/finals/guest-store.ts.
class FakeRequest<T = unknown> {
  result!: T;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
  transaction: FakeTransaction | null = null;
}

class FakeStore {
  readonly data = new Map<string, Record<string, unknown>>();
  readonly indexes = new Map<string, string>();
  readonly indexNames = {
    contains: (name: string) => this.indexes.has(name),
  };

  createIndex(name: string, keyPath: string) {
    this.indexes.set(name, keyPath);
  }
}

class FakeObjectStoreView {
  constructor(private readonly store: FakeStore, private readonly tx: FakeTransaction) {}

  get indexNames() {
    return this.store.indexNames;
  }

  createIndex(name: string, keyPath: string) {
    this.store.createIndex(name, keyPath);
  }

  get(key: string) {
    return this.tx.enqueue(() => {
      const value = this.store.data.get(key);
      return value === undefined ? undefined : structuredClone(value);
    });
  }

  getAll() {
    return this.tx.enqueue(() => [...this.store.data.values()].map((value) => structuredClone(value)));
  }

  add(value: Record<string, unknown>) {
    return this.tx.enqueue(() => {
      const key = String(value.id);
      if (this.store.data.has(key)) throw new Error(`Key ${key} already exists`);
      this.store.data.set(key, structuredClone(value));
      return key;
    });
  }

  put(value: Record<string, unknown>) {
    return this.tx.enqueue(() => {
      const key = String(value.id);
      this.store.data.set(key, structuredClone(value));
      return key;
    });
  }

  delete(key: string) {
    return this.tx.enqueue(() => {
      this.store.data.delete(key);
      return undefined;
    });
  }

  index(name: string) {
    const keyPath = this.store.indexes.get(name);
    if (!keyPath) throw new Error(`Missing index ${name}`);
    return {
      getAll: (query?: unknown) =>
        this.tx.enqueue(() =>
          [...this.store.data.values()]
            .filter((row) => query === undefined || row[keyPath] === query)
            .map((row) => structuredClone(row)),
        ),
    };
  }
}

class FakeTransaction {
  error: Error | null = null;
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private pending = 0;
  private scheduled = false;

  constructor(private readonly stores: Map<string, FakeStore>) {}

  objectStore(name: string) {
    const store = this.stores.get(name);
    if (!store) throw new Error(`Missing store ${name}`);
    return new FakeObjectStoreView(store, this);
  }

  enqueue<T>(fn: () => T): FakeRequest<T> {
    const req = new FakeRequest<T>();
    this.pending++;
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.();
      } catch (err) {
        req.error = err instanceof Error ? err : new Error(String(err));
        this.error = req.error;
        req.onerror?.();
        this.onerror?.();
      } finally {
        this.pending--;
        if (this.pending === 0 && !this.scheduled) {
          this.scheduled = true;
          queueMicrotask(() => {
            if (!this.error) this.oncomplete?.();
          });
        }
      }
    });
    return req;
  }
}

class FakeDatabase {
  readonly stores = new Map<string, FakeStore>();
  readonly objectStoreNames = {
    contains: (name: string) => this.stores.has(name),
  };

  createObjectStore(name: string) {
    const store = new FakeStore();
    this.stores.set(name, store);
    return store;
  }

  transaction() {
    return new FakeTransaction(this.stores);
  }

  close() {}
}

const databases = new Map<string, FakeDatabase>();
(globalThis as unknown as { indexedDB: unknown }).indexedDB = {
  open(name: string) {
    const req = new FakeRequest<FakeDatabase>();
    queueMicrotask(() => {
      let db = databases.get(name);
      const isNew = !db;
      if (!db) {
        db = new FakeDatabase();
        databases.set(name, db);
      }
      req.result = db;
      if (isNew) {
        req.transaction = new FakeTransaction(db.stores);
        req.onupgradeneeded?.();
      }
      req.onsuccess?.();
    });
    return req;
  },
};

const course = "pharmacokinetics";
const objectives: Objective[] = [{ id: "obj-1", title: "Clearance", topic: "PK" }];
const questions: Question[] = [
  {
    id: "q-ai-1",
    number: 1,
    stem: "Which parameter determines steady-state concentration?",
    options: ["Clearance", "Volume of distribution", "Half-life", "Bioavailability"],
    answer: "A",
    rationale: "Css depends on dosing rate and clearance.",
    objectiveIds: ["obj-1"],
    sources: [],
  },
  {
    id: "q-ai-2",
    number: 2,
    stem: "Which parameter determines loading dose?",
    options: ["Clearance", "Volume of distribution", "Elimination rate", "pKa"],
    answer: "B",
    rationale: "Loading dose depends on Vd.",
    objectiveIds: ["obj-1"],
    sources: [],
  },
];
const banks = { revisions: null, load: async () => { throw new Error("unused"); } };

// 1. Seed a completed guest AI exam, a dependent review drill, a chained second review drill,
//    and an orphaned legacy review drill referencing an unmapped guest UUID.
const aiId = crypto.randomUUID();
const artifactToken = "signed.artifact.token";
await putGuestAI({
  id: aiId,
  course,
  title: "Guest AI Exam",
  createdAt: Date.now() - 10_000,
  updatedAt: Date.now() - 9_000,
  status: "ready",
  artifact: artifactToken,
});

const aiAttempt = await startGuestAIExam(course, "Guest AI Exam", questions, "exam", 30, aiId);
await updateGuestAttempt(course, aiAttempt.id, { qid: "q-ai-1", answer: "B" }, objectives); // missed
await updateGuestAttempt(course, aiAttempt.id, { qid: "q-ai-2", answer: "A" }, objectives); // missed
await updateGuestAttempt(course, aiAttempt.id, { submit: true }, objectives);

const review1 = await startGuestReview(course, [{ attemptId: aiAttempt.id }], banks);
await updateGuestAttempt(course, review1.id, { qid: "q-ai-1", answer: "B" }, objectives); // still missed
await updateGuestAttempt(course, review1.id, { qid: "q-ai-2", answer: "B" }, objectives); // correct
await updateGuestAttempt(course, review1.id, { submit: true }, objectives);

const review2 = await startGuestReview(course, [{ attemptId: review1.id }], banks);

const legacyOrphanSourceId = crypto.randomUUID();
const db = databases.get("p2-finals-guest-v1")!;
const legacyDrillId = crypto.randomUUID();
db.stores.get("attempts")!.data.set(legacyDrillId, {
  id: legacyDrillId,
  course,
  version: null,
  kind: "drill",
  title: "Legacy orphan review",
  mode: "study",
  createdAt: Date.now() - 5_000,
  updatedAt: Date.now() - 4_000,
  deadline: null,
  submittedAt: Date.now() - 4_000,
  answers: { "q-ai-1": "A" },
  flags: [],
  checked: ["q-ai-1"],
  cursor: 0,
  questions: [questions[0]],
  reviewSources: [legacyOrphanSourceId],
});

// 2. Snapshot pre-import exports as GuestMerge does.
const { drills: preDrills, aiBatches } = await exportGuestMergeSnapshot();
const preReview1 = preDrills.find((d) => d.id === review1.id)!;
const preReview2 = preDrills.find((d) => d.id === review2.id)!;
assert.deepEqual(preReview1.reviewSources, [aiAttempt.id, aiAttempt.id]);
assert.deepEqual(preReview2.reviewSources, [review1.id]);

assert.equal(aiBatches.length, 1);
assert.equal(aiBatches[0].attempts.length, 1);
assert.equal(aiBatches[0].attempts[0].id, aiAttempt.id);

// 3. Simulate POST /api/guest/import-exam returning attemptIdMap, then remap BEFORE deleting AI data.
const serverRemappedAIId = crypto.randomUUID();
const attemptIdMap = { [aiAttempt.id]: serverRemappedAIId };
const updatedIds = await remapGuestReviewSources(attemptIdMap);
assert.deepEqual(updatedIds, [review1.id], "only drills referencing the remapped AI attempt should be updated");

const deletedAI = await acknowledgeGuestAIImports(aiBatches[0].attempts);
assert.deepEqual(deletedAI, [aiAttempt.id]);
const deletedArtifact = await acknowledgeGuestAIArtifact(aiId, artifactToken);
assert.equal(deletedArtifact, true);

// 4. Simulate mid-sync failure after AI cleanup and retry: IndexedDB already holds remapped reviewSources!
const { drills: postFailureDrills } = await exportGuestMergeSnapshot();
const persistedReview1 = postFailureDrills.find((d) => d.id === review1.id)!;
const persistedReview2 = postFailureDrills.find((d) => d.id === review2.id)!;
const persistedLegacy = postFailureDrills.find((d) => d.id === legacyDrillId)!;
assert.deepEqual(persistedReview1.reviewSources, [serverRemappedAIId, serverRemappedAIId],
  "persisted review drill must hold remapped server AI attempt ID across retries");
assert.equal(persistedReview1.updatedAt, preReview1.updatedAt,
  "remapping reviewSources must not mutate updatedAt");
assert.deepEqual(persistedReview2.reviewSources, [review1.id],
  "chained review drill must continue referencing review1's preserved ID");
assert.deepEqual(persistedLegacy.reviewSources, [legacyOrphanSourceId],
  "legacy unmapped review drill must remain intact");

// 5. Verify acknowledgeUnchangedGuestDrills fails to delete with stale unremapped payload,
//    and succeeds with the rewritten payload constructed by GuestMerge.
assert.deepEqual(await acknowledgeUnchangedGuestDrills([preReview1]), [],
  "stale unremapped drill payload must not match remapped IndexedDB record");

const remappedInMemoryReview1 = {
  ...preReview1,
  reviewSources: preReview1.reviewSources!.map((id) => attemptIdMap[id] ?? id),
};
assert.deepEqual(await acknowledgeUnchangedGuestDrills([remappedInMemoryReview1]), [review1.id],
  "rewritten review drill payload matches persisted IndexedDB record and is deleted");
assert.deepEqual(await acknowledgeUnchangedGuestDrills([preReview2]), [review2.id],
  "chained review drill matches persisted IndexedDB record and is deleted");

// 6. Legacy orphan drill remains intact in IndexedDB because it was not acknowledged.
const { drills: remaining } = await exportGuestMergeSnapshot();
assert.deepEqual(remaining.map((d) => d.id), [legacyDrillId]);

// 7. Due review drills persist and export the explicit dueDrill marker with the server-compatible title.
const dueSource = await startGuestDrill(course, "Quick drill", questions);
await updateGuestAttempt(course, dueSource.id, { qid: "q-ai-1", answer: "B" }, objectives);
await updateGuestAttempt(course, dueSource.id, { submit: true }, objectives);
const dueDrill = await startGuestReview(course, [{ attemptId: dueSource.id, qid: "q-ai-1" }], banks, { dueDrill: true });
const dueExport = (await exportGuestMergeSnapshot()).drills.find((record) => record.id === dueDrill.id);
assert.ok(dueExport, "due review drill is exported");
assert.equal(dueExport.title, "Due review drill");
assert.equal(dueExport.dueDrill, true, "due review drill persists and exports the explicit dueDrill marker");

// 8. remapGuestTutorChats updates explanation.attemptId in IndexedDB without mutating updatedAt,
//    preserves unmapped chats, and matches acknowledgeGuestTutorChats.
{
  const premadeRawId = crypto.randomUUID();
  const premadeServerId = crypto.randomUUID();
  const drillRawId = crypto.randomUUID();
  const drillServerId = crypto.randomUUID();
  const failedAttemptId = crypto.randomUUID();
  const chatMappedId = crypto.randomUUID();
  const chatDeferredId = crypto.randomUUID();
  const chatUpdatedAt = Date.now() - 2_000;

  db.stores.get("guest-tutor")!.data.set(chatMappedId, {
    id: chatMappedId,
    course,
    title: "Mapped explanation chat",
    createdAt: chatUpdatedAt - 1_000,
    updatedAt: chatUpdatedAt,
    messages: [
      { id: crypto.randomUUID(), role: "tutor", text: "Premade", mode: "explain", explanation: { attemptId: premadeRawId, qid: "q-ai-1" } },
      { id: crypto.randomUUID(), role: "tutor", text: "Drill", mode: "explain", explanation: { attemptId: drillRawId, qid: "q-ai-2" } },
      { id: crypto.randomUUID(), role: "tutor", text: "AI", mode: "explain", explanation: { attemptId: aiAttempt.id, qid: "q-ai-1" } },
    ],
  });
  db.stores.get("guest-tutor")!.data.set(chatDeferredId, {
    id: chatDeferredId,
    course,
    title: "Deferred explanation chat",
    createdAt: chatUpdatedAt - 1_000,
    updatedAt: chatUpdatedAt,
    messages: [
      { id: crypto.randomUUID(), role: "tutor", text: "Failed attempt", mode: "explain", explanation: { attemptId: failedAttemptId, qid: "q-ai-1" } },
    ],
  });

  const remappedChatIds = await remapGuestTutorChats({
    [premadeRawId]: premadeServerId,
    [drillRawId]: drillServerId,
    [aiAttempt.id]: serverRemappedAIId,
  });
  assert.deepEqual(remappedChatIds, [chatMappedId], "only chats with matching attempt IDs must be updated");

  const { tutorChats } = await exportGuestMergeSnapshot();
  const mappedChat = tutorChats.find((c) => c.id === chatMappedId)!;
  const deferredChat = tutorChats.find((c) => c.id === chatDeferredId)!;
  assert.equal(mappedChat.updatedAt, chatUpdatedAt, "remapping tutor chats must not mutate updatedAt");
  assert.deepEqual(
    mappedChat.messages.map((m) => m.explanation?.attemptId),
    [premadeServerId, drillServerId, serverRemappedAIId],
    "premade, drill, and AI explanation.attemptId values must be persisted in IndexedDB",
  );
  assert.equal(
    deferredChat.messages[0]?.explanation?.attemptId,
    failedAttemptId,
    "chat referencing unmapped/failed attempt must remain intact",
  );

  const deletedChats = await acknowledgeGuestTutorChats([mappedChat]);
  assert.deepEqual(deletedChats, [chatMappedId], "remapped chat must be acknowledged and deleted cleanly");
  assert.ok(db.stores.get("guest-tutor")!.data.has(chatDeferredId), "deferred chat must remain in IndexedDB for retry");
}

console.log("Guest review drill source remapping checks passed.");
