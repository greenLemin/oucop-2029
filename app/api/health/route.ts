import { env } from "cloudflare:workers";
import { createHealthResponse } from "@/lib/health";

export const dynamic = "force-dynamic";

export function GET() {
  return createHealthResponse("GET", { version: env.APP_VERSION });
}

export function HEAD() {
  return createHealthResponse("HEAD", { version: env.APP_VERSION });
}
