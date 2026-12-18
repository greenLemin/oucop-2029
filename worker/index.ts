import { chatRuntime } from "../lib/chat/runtime";
import handler from "vinext/server/fetch-handler";
import { guestSession } from "../lib/finals/guest-ai";
import { createClient, type Session } from "@supabase/supabase-js";
import { safeRelativeReturnPath } from "../lib/account-links";

function sessionCookies(headers: Headers, session?: Session) {
  for (const [key, value, ttl] of [
    ["access", session?.access_token, session?.expires_in],
    ["refresh", session?.refresh_token, 2592000],
  ] as const)
    headers.append(
      "Set-Cookie",
      `oucop_${key}=${value || ""}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${value ? ttl : 0}`,
    );
}

function loginForm(message = "", status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · OUCOP 2029</title><style>body{font:16px system-ui;color:#202935;background:#f6f5f2}main{max-width:360px;margin:10vh auto;padding:2rem;background:white;border-radius:16px}input,button{box-sizing:border-box;width:100%;font:inherit;padding:.8rem;margin:.5rem 0 1rem;border:1px solid #ccc;border-radius:8px}button{background:#782c37;color:white;cursor:pointer}button+button{background:white;color:#782c37}a{color:#782c37}</style>
<main><small>OUCOP 2029</small><h1>Sign in</h1><p>${message}</p><form method="post"><label>Email<input required name="email" type="email" autocomplete="email"></label><label>Password<input required name="password" type="password" minlength="8" autocomplete="current-password"></label><button name="action" value="login">Sign in</button><button name="action" value="create">Create account</button></form><a href="/">Continue as guest</a></main></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      },
    },
  );
}

const worker = {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    const cookie = request.headers.get("cookie") || "";
    const refresh = cookie.match(/(?:^|;\s*)oucop_refresh=([^;]+)/)?.[1];
    const auth = () =>
      createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }).auth;
    if (url.pathname === "/signin" || url.pathname === "/signout") {
      const headers = new Headers({
        Location: safeRelativeReturnPath(
          url.searchParams.get("return_to") || "/",
        ),
        "Cache-Control": "no-store",
      });
      if (
        request.headers.get("sec-fetch-site") === "cross-site" &&
        url.pathname === "/signout"
      )
        return new Response(null, { status: 403 });
      if (url.pathname === "/signout") {
        const access = cookie.match(/(?:^|;\s*)oucop_access=([^;]+)/)?.[1];
        if (access) await auth().admin.signOut(access, "local");
        sessionCookies(headers);
      } else {
        if (request.method === "GET") return loginForm();
        if (
          request.method !== "POST" ||
          request.headers.get("origin") !== url.origin
        )
          return new Response(null, { status: 403 });
        const form = await request.formData();
        const credentials = {
          email: String(form.get("email")).trim(),
          password: String(form.get("password")),
        };
        const client = auth();
        const { data, error } =
          form.get("action") === "create"
            ? await client.signUp({
                ...credentials,
                options: { emailRedirectTo: url.origin + "/signin" },
              })
            : await client.signInWithPassword(credentials);
        if (error)
          return loginForm(
            error.status === 429
              ? "Too many attempts. Try again later."
              : "Check your email and password, then try again.",
            400,
          );
        if (!data.session)
          return loginForm(
            "Check your email to confirm your account, then sign in.",
          );
        sessionCookies(headers, data.session);
      }
      return new Response(null, { status: 303, headers });
    }
    let session: Session | null = null;
    if (refresh && !cookie.includes("oucop_access=")) {
      const result = await auth().refreshSession({ refresh_token: refresh });
      session = result.data.session;
      if (session) {
        const headers = new Headers(request.headers);
        headers.set(
          "cookie",
          cookie + "; oucop_access=" + session.access_token,
        );
        request = new Request(request, { headers });
      }
    }
    let guestCookie: string | undefined;
    if ((url.pathname === "/chat" || url.pathname.startsWith("/chat/") || url.pathname.startsWith("/api/chat/")) && !request.headers.get("cookie")?.includes("oucop_chat_guest=")) {
      const guest = await guestSession(new Request(request.url));
      guestCookie = guest.setCookie?.replace("p2_finals_guest=", "oucop_chat_guest=").replace("Path=/api/finals/", "Path=/");
      const headers = new Headers(request.headers);
      headers.set("cookie", (headers.get("cookie") || "") + "; " + guestCookie!.split(";")[0]);
      request = new Request(request, {headers});
    }
    const handle = () => handler.fetch(request, env, ctx);
    const response = await (request.method === "POST" && /\/(?:chat|tutor-chat)\/threads\/[^/]+\/runs$/.test(url.pathname)
      ? chatRuntime.run({requests:0,finishing:false,waitUntil:task=>ctx.waitUntil(task)},handle)
      : handle());
    if (!session && !guestCookie) return response;
    const updated = new Response(response.body, response);
    if (session) sessionCookies(updated.headers, session);
    if (guestCookie) updated.headers.append("Set-Cookie", guestCookie);
    return updated;
  },
};
export default worker;
