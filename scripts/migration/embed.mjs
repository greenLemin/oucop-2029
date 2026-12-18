import { createClient } from "@supabase/supabase-js";
const env = process.env;
if (!env.OU_LITELLM_API_KEY || env.FINALS_EMBEDDING_DIMENSIONS !== "512")
  throw Error("Missing OU configuration");
const db = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
async function batch() {
  const { data: rows, error } = await db
    .from("chunks")
    .select("id,course,body")
    .gte("id", Number(process.env.START_ID || 1))
    .lte("id", Number(process.env.END_ID || 1000000))
    .is("embedding", null)
    .order("id")
    .limit(32);
  if (error) throw Error(error.message);
  if (!rows.length) return false;
  const res = await fetch(env.FINALS_EMBEDDING_ENDPOINT, {
    method: "POST",
    signal: AbortSignal.timeout(60000),
    headers: {
      Authorization: "Bearer " + env.OU_LITELLM_API_KEY,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.FINALS_EMBEDDING_MODEL,
      input: rows.map((r) => r.body),
    }),
  });
  if (!res.ok)
    throw Error(
      "Provider " + res.status + " " + res.headers.get("content-type"),
    );
  const { data } = await res.json();
  if (data.length !== rows.length) throw Error("Count mismatch");
  const vectors = data
    .sort((a, b) => a.index - b.index)
    .map(({ index, embedding }, i) => {
      const v = embedding.slice(0, 512),
        norm = Math.hypot(...v);
      if (index !== i || v.length !== 512 || !norm || !v.every(Number.isFinite))
        throw Error("Invalid embedding");
      return { course: rows[i].course, id: rows[i].id, embedding: v.map((x) => x / norm) };
    });
  const saved = await db.rpc("save_embeddings", { items: vectors });
  if (saved.error) throw Error(saved.error.message);
  console.log(rows.at(-1).id, saved.data);
  return true;
}
for (let failures = 0; ;) {
  try {
    if (!(await batch())) break;
    failures = 0;
  } catch (e) {
    console.error(e.message);
    if (++failures >= 4 || /Provider 40[13]/.test(e.message)) throw e;
    await new Promise((r) => setTimeout(r, 2000 * 2 ** failures));
  }
}
