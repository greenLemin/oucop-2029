import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
export async function seedTeaching(bucket, course) {
  const data = JSON.parse(
    await readFile(
      new URL("../data/" + course + ".json", import.meta.url),
      "utf8",
    ),
  );
  const objective = data.objectives[0];
  const documents = data.documents
    .map(({ id, sha256, pages }) => ({ id, sha256, pages }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const manifest = createHash("sha256")
    .update(
      JSON.stringify(
        documents.map(({ id, sha256, pages }) => [id, sha256, pages]),
      ),
    )
    .digest("hex");
  await bucket.put(
    "finals-index/" + course + "/corpus.json",
    JSON.stringify({
      course,
      documents,
      pages: [
        {
          ...objective.evidencePages[0],
          purpose: "teaching",
          text:
            "The blue classroom card is the marked reference. " +
            objective.title,
        },
      ],
    }),
    { customMetadata: { manifest, revision: "test" } },
  );
  return objective.id;
}
export function solution(options) {
  return {
    reasoning: "The reference explicitly identifies the marked card.",
    trap: "Do not confuse the color of an unrelated card with the reference.",
    explanations: options.map(
      (option) =>
        option +
        " is " +
        (/blue/i.test(option) ? "" : "not ") +
        "the marked reference.",
    ),
  };
}
