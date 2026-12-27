import { AuthClient } from "@supabase/auth-js";
import { PostgrestClient } from "@supabase/postgrest-js";

export function normalizeSupabaseBaseUrl(url) {
  const trimmed = (url ?? "").trim();
  if (!trimmed) {
    throw new Error("SUPABASE_URL is required.");
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error("Invalid SUPABASE_URL: must be a valid HTTP or HTTPS URL.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid SUPABASE_URL: provided URL is malformed.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid SUPABASE_URL: must be a valid HTTP or HTTPS URL.");
  }
  return trimmed.replace(/\/+$/, "");
}

function createSupabaseHeaders(key) {
  if (!key || typeof key !== "string" || !key.trim()) {
    throw new Error("Supabase API key is required.");
  }
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
  };
}

export function createPostgrestClient(url, key, options = {}) {
  const baseUrl = normalizeSupabaseBaseUrl(url);
  const headers = createSupabaseHeaders(key);
  return new PostgrestClient(`${baseUrl}/rest/v1`, {
    schema: "public",
    ...options,
    headers: {
      ...headers,
      ...options.headers,
    },
  });
}

export function createAuthClient(url, key, options = {}) {
  const baseUrl = normalizeSupabaseBaseUrl(url);
  const headers = createSupabaseHeaders(key);
  return new AuthClient({
    url: `${baseUrl}/auth/v1`,
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
    hasCustomAuthorizationHeader: true,
    ...options,
    headers: {
      ...headers,
      ...options.headers,
    },
  });
}
