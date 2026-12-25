import assert from "node:assert/strict";
import {
  commitBoundedInteger,
  filterObjectivesByTopic,
} from "../components/finals/ExamBuilderControls";
import type { Objective } from "../lib/finals/types";

// 1. Empty, whitespace, and non-numeric drafts restore the fallback
assert.equal(commitBoundedInteger("", 1, 50, 15), 15, "empty total draft restores previous total");
assert.equal(commitBoundedInteger("   ", 1, 50, 15), 15, "whitespace total draft restores previous total");
assert.equal(commitBoundedInteger("abc", 1, 50, 15), 15, "non-numeric draft restores fallback");
assert.equal(commitBoundedInteger("12.5", 1, 50, 15), 15, "fractional draft restores fallback");
assert.equal(commitBoundedInteger("12abc", 1, 50, 15), 15, "trailing non-digits restore fallback");
assert.equal(commitBoundedInteger("", 0, 15, 5), 5, "empty calculations draft restores previous calculations");
assert.equal(commitBoundedInteger("   ", 0, 15, 0), 0, "empty calculations draft restores zero fallback");

// 2. Valid trimmed integers parse and clamp to [min, max]
assert.equal(commitBoundedInteger("25", 1, 50, 10), 25, "multi-digit integer commits cleanly");
assert.equal(commitBoundedInteger(" 25 ", 1, 50, 10), 25, "trimmed multi-digit integer commits cleanly");
assert.equal(commitBoundedInteger("025", 1, 50, 10), 25, "leading zeros parse cleanly");
assert.equal(commitBoundedInteger("0", 1, 50, 10), 1, "zero total clamps to min=1");
assert.equal(commitBoundedInteger("-5", 1, 50, 10), 1, "negative total clamps to min=1");
assert.equal(commitBoundedInteger("999", 1, 50, 10), 50, "over-limit total clamps to max");
assert.equal(commitBoundedInteger("0", 0, 25, 5), 0, "zero calculations is allowed");
assert.equal(commitBoundedInteger("-3", 0, 25, 5), 0, "negative calculations clamps to min=0");
assert.equal(commitBoundedInteger("40", 0, 25, 5), 25, "over-total calculations clamps to boundedTotal");
assert.equal(commitBoundedInteger("999999999999999999999", 1, 50, 10), 50, "huge integers clamp safely");

// 3. Simulated multi-digit edit preserves saved calculation count
{
  let total = 15;
  let calculations = 5;
  let totalChangeCalls = 0;
  let totalDraft: string | null = null;
  const limit = 50;

  const onTotalChange = (nextTotal: number) => {
    totalChangeCalls += 1;
    total = nextTotal;
    calculations = Math.min(calculations, nextTotal);
  };

  const commitTotal = () => {
    if (totalDraft === null) return;
    const next = commitBoundedInteger(totalDraft, 1, limit, total);
    totalDraft = null;
    if (next !== total) onTotalChange(next);
  };

  // User clears Question count and types "2" then "5"
  totalDraft = "";
  assert.equal(totalChangeCalls, 0, "clearing draft does not emit onTotalChange");
  assert.equal(calculations, 5, "clearing draft does not clamp calculations to 1");

  totalDraft = "2";
  assert.equal(totalChangeCalls, 0, "first digit does not emit onTotalChange");
  assert.equal(calculations, 5, "first digit does not clamp calculations to 2");

  totalDraft = "25";
  commitTotal();
  assert.equal(total, 25, "committing multi-digit draft updates total to 25");
  assert.equal(calculations, 5, "saved calculation count is preserved across multi-digit edit");
  assert.equal(totalDraft, null, "draft clears back to null after commit");
  assert.equal(totalChangeCalls, 1, "onTotalChange runs once on commit");

  // User clears Question count and blurs without typing
  totalDraft = "";
  commitTotal();
  assert.equal(total, 25, "empty blur restores previous boundedTotal instead of snapping to 1");
  assert.equal(calculations, 5, "empty blur preserves saved calculations");
  assert.equal(totalDraft, null, "draft clears back to null after fallback restore");
  assert.equal(totalChangeCalls, 1, "no-op empty blur does not fire onTotalChange");
}

// 4. Existing objective filtering helper remains intact
{
  const objectives: Objective[] = [
    { id: "obj-1", topic: "Renal", title: "Calculate creatinine clearance" },
    { id: "obj-2", topic: "Hepatic", title: "Describe first-pass metabolism" },
  ];
  const groups = filterObjectivesByTopic(objectives, ["Renal", "Hepatic"], "creatinine");
  assert.deepEqual(groups, [{ topic: "Renal", items: [objectives[0]] }]);
}

console.log(
  "ExamBuilderControls checks passed: empty fallback, clamping, multi-digit edits, and calculation preservation.",
);
