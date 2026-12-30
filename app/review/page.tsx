import type { Metadata } from "next";
import { chatAllowed } from "@/lib/chat/access";
import { getAccountStatus } from "../account";
import { SiteHeader } from "@/components/finals/Shell";
import { AuthOutageNotice } from "@/components/finals/RouteStatus";
import { GuestMerge } from "@/components/finals/GuestMerge";
import { UnifiedCardReview } from "@/components/finals/UnifiedCardReview";
import { activeCourses } from "@/lib/finals/catalog";
import { config, isOwner } from "@/lib/finals/db";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Daily flashcard review",
  description: "Review all due flashcards across active P2 courses in one session.",
};

const reviewCourses = activeCourses.map(({ id, title, code }) => ({
  id,
  title,
  code,
}));

export default async function ReviewPage() {
  const { user, authUnavailable } = await getAccountStatus();
  const canChat = chatAllowed(user);
  const owner = Boolean(user && isOwner(user));
  const initialToday = new Date().toISOString().slice(0, 10);

  return (
    <>
      <SiteHeader
        signedIn={Boolean(user)}
        showChat={canChat}
        owner={Boolean(owner && config.FINALS_MAINTENANCE === "true")}
        returnTo="/review"
        courses={reviewCourses}
      />
      <main className="frame" id="main-content">
        {authUnavailable && <AuthOutageNotice />}
        {user && <GuestMerge />}
        <UnifiedCardReview
          courses={reviewCourses}
          signedIn={Boolean(user)}
          initialToday={initialToday}
        />
      </main>
    </>
  );
}
