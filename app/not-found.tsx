import type { Metadata } from "next";
import { getAccount } from "@/app/account";
import { chatAllowed } from "@/lib/chat/access";
import { config, isOwner } from "@/lib/finals/db";
import { SiteHeader } from "@/components/finals/Shell";

export const metadata: Metadata = { title: "Page unavailable" };

export default async function NotFound() {
  const user = await getAccount();
  const canChat = chatAllowed(user);
  const owner = Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user));
  return (
    <>
      <SiteHeader signedIn={Boolean(user)} showChat={canChat} owner={owner} />
      <main className="frame launcher" id="main-content">
        <section className="panel" style={{ maxWidth: "34rem", marginInline: "auto", marginTop: "2rem" }}>
          <h1>Page unavailable</h1>
          <p className="muted" style={{ marginTop: ".6rem" }}>
            This address does not point to an active finals page.
          </p>
          <div className="button-row" style={{ marginTop: "1.25rem" }}>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
            <a className="button primary" href="/">
              All courses
            </a>
          </div>
        </section>
      </main>
    </>
  );
}
