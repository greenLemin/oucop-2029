import { db } from "@/lib/finals/db";
import { courses, findCourse } from "@/lib/finals/catalog";
import { generationCorpusReady } from "@/lib/finals/corpus";
import { chatConfiguration } from "@/lib/chat/models";

async function safeCount(sql: string) {
  try {
    return await db().prepare(sql).first<number>("count");
  } catch {
    return null;
  }
}

// Render only inside the owner-ID-gated maintenance page. No student content or IDs.
export async function AiOverview() {
  const [registry, coverage, active, minute] = await Promise.all([
    chatConfiguration().catch(() => null),
    Promise.all(
      courses.map(async (c) => ({
        title: c.title,
        ready: await generationCorpusReady({
          course: c.id,
          data: findCourse(c.id)!.data,
        }).catch(() => false),
      })),
    ).catch(() => null),
    // prettier-ignore
    safeCount("SELECT count(*) AS count FROM finals_ai_active WHERE (scope_key='global' OR scope_key LIKE 'global:%') AND expires_at>(extract(epoch FROM clock_timestamp())*1000)::bigint"),
    // prettier-ignore
    safeCount("SELECT count(*) AS count FROM finals_ai_admissions WHERE (scope_key='global' OR scope_key LIKE 'global:%') AND window_start=(floor(extract(epoch FROM clock_timestamp())/60)*60000)::bigint"),
  ]);
  const metricsUnavailable = active === null || minute === null;
  return (
    <details className="panel">
      <summary>AI status and course coverage</summary>
      {metricsUnavailable ? (
        <p className="notice" role="status">
          Live AI request metrics are temporarily unavailable. Question reports
          above remain ready to review.
        </p>
      ) : (
        <p>
          {active} active requests · {minute} calls admitted this minute
        </p>
      )}
      {registry ? (
        <>
          <p>
            Last model checks ·{" "}
            {registry.models
              .map((m) => m.label + " (" + m.status + ")")
              .join(", ")}
          </p>
          <p>
            {registry.embedding?.alias
              ? "Text embeddings verified"
              : "Full-text search available"}{" "}
            · A model check does not guarantee current availability.
          </p>
        </>
      ) : (
        <p className="muted">
          Model status checks are temporarily unavailable.
        </p>
      )}
      {coverage ? (
        <ul>
          {coverage.map((c) => (
            <li key={c.title}>
              {c.title} ·{" "}
              {c.ready ? "Current index" : "Check index or use bundled pages"}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">
          Course index coverage is temporarily unavailable.
        </p>
      )}
    </details>
  );
}
