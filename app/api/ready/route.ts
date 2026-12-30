import { env } from "cloudflare:workers";
import { normalizeSupabaseBaseUrl, supabaseFetch } from "@/db";
import {
  createReadinessResponse,
  READY_CHECK_TIMEOUT_MS,
  runReadinessChecks,
} from "@/lib/health";

export const dynamic = "force-dynamic";

async function handleReadiness(method: "GET" | "HEAD") {
  const payload = await runReadinessChecks({
    timeoutMs: READY_CHECK_TIMEOUT_MS,
    checkSupabase: async (signal) => {
      const baseUrl = normalizeSupabaseBaseUrl(env.SUPABASE_URL);
      const key = env.SUPABASE_SECRET_KEY;
      if (!key) {
        throw new Error("SUPABASE_SECRET_KEY unavailable");
      }
      const response = await supabaseFetch(
        `${baseUrl}/rest/v1/courses?select=id&limit=1`,
        {
          method: "GET",
          headers: {
            apikey: key,
            Authorization: `Bearer ${key}`,
          },
          signal,
        },
        READY_CHECK_TIMEOUT_MS,
      );
      try {
        if (!response.ok) {
          throw new Error("Supabase readiness check failed");
        }
      } finally {
        await response.body?.cancel().catch(() => undefined);
      }
    },
    checkR2: async () => {
      if (!env.COURSE_PDFS) {
        throw new Error("COURSE_PDFS binding unavailable");
      }
      await env.COURSE_PDFS.list({ limit: 1 });
    },
  });

  return createReadinessResponse(method, payload);
}

export function GET() {
  return handleReadiness("GET");
}

export function HEAD() {
  return handleReadiness("HEAD");
}
