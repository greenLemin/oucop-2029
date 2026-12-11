import { ArrowRight, Sparkles } from "lucide-react";
import { chatAllowed } from "@/lib/chat/access";
import { getChatGPTUser } from "./chatgpt-auth";
import { CourseGlyph, SiteHeader } from "@/components/finals/Shell";
import { activeCourses, findCourse } from "@/lib/finals/catalog";
import { TimeRemaining } from "@/components/finals/TimeRemaining";
import { latestLauncherPractice } from "@/lib/finals/attempts";
import { config, isOwner } from "@/lib/finals/db";
import { courseLink } from "@/lib/finals/links";
import { GuestMerge } from "@/components/finals/GuestMerge";

export const dynamic = "force-dynamic";

export default async function Launcher() {
  const user = await getChatGPTUser();
  const canChat = chatAllowed(user?.userId);
  const resume = user ? await latestLauncherPractice(user.userId).catch(() => null) : null;
  const resumeCourse = resume ? findCourse(resume.course) : undefined;
  const featuredCount = Number(Boolean(resume)) + Number(canChat);

  return (
    <>
      <SiteHeader
        signedIn={Boolean(user)}
        showChat={canChat}
        hideChatOnMobile
        owner={Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user))}
      />
      <main className="frame launcher" id="main-content">
        <section className="launcher-intro" aria-labelledby="launcher-title">
          <div className="launcher-heading">
            <h1 id="launcher-title">P2 Finals</h1>
            <p>Practice exams, AI study tools, and course PDFs in one calm workspace.</p>
          </div>
        </section>

        {user && <GuestMerge />}

        {featuredCount > 0 && (
          <div className={"launcher-featured" + (featuredCount === 1 ? " is-single" : "")}>
            {resume && (
              <section className="featured-card is-resume" aria-labelledby="resume-title">
                <div>
                  <div className="featured-card-top">
                    <span className="featured-card-kicker">Continue studying</span>
                    <div className="button-row" style={{ gap: ".4rem" }}>
                      {resumeCourse?.code && <span className="course-code">{resumeCourse.code}</span>}
                      <span className="meta-pill">
                        {resume.attempt.answered}/{resume.attempt.total} answered
                        {resume.attempt.deadline && (
                          <>
                            {" · "}
                            <TimeRemaining deadline={resume.attempt.deadline} serverTime={resume.serverTime} />
                          </>
                        )}
                      </span>
                    </div>
                  </div>
                  <p className="featured-card-title" id="resume-title">
                    {resume.courseTitle} · {resume.attempt.title}
                  </p>
                </div>
                <div className="progress-track" aria-hidden="true">
                  <div
                    className="progress-fill"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round((resume.attempt.answered / Math.max(1, resume.attempt.total)) * 100),
                      )}%`,
                    }}
                  />
                </div>
                <div className="featured-card-bottom">
                  <span className="muted" style={{ fontSize: ".85rem" }}>
                    {user ? "Synced to your account" : "Saved in browser"}
                  </span>
                  <a
                    className="button primary"
                    href={courseLink(resume.course) + "?attempt=" + encodeURIComponent(resume.attempt.id)}
                  >
                    Resume practice
                    <ArrowRight size={16} aria-hidden="true" />
                  </a>
                </div>
              </section>
            )}

            {canChat && (
              <section className="featured-card" aria-labelledby="study-chat-title">
                <div className="featured-chat-head">
                  <span className="featured-chat-icon" aria-hidden="true">
                    <Sparkles size={20} />
                  </span>
                  <div>
                    <h2 id="study-chat-title" style={{ fontSize: "1.1rem" }}>
                      Study Chat
                    </h2>
                    <p className="featured-card-sub">
                      Ask across all courses with lecture citations and inline quizzes.
                    </p>
                  </div>
                </div>
                <div className="featured-card-bottom">
                  <span className="meta-pill">All courses · Citations</span>
                  <a className="button primary" href="/chat">
                    Open Study Chat
                    <ArrowRight size={16} aria-hidden="true" />
                  </a>
                </div>
              </section>
            )}
          </div>
        )}

        <section aria-labelledby="classes-title">
          <div className="register-heading">
            <h2 id="classes-title">Your courses</h2>
            <span className="meta-pill">{activeCourses.length} Fall finals</span>
          </div>
          <div className="class-grid">
            {activeCourses.map((course) => {
              const data = findCourse(course.id)?.data;
              const versions = Object.keys(data?.exams ?? {}).length;
              const docCount = data?.documents.length ?? 0;
              const objectiveCount = data?.objectives.length ?? 0;
              const summaryParts = [
                versions > 0
                  ? versions === 1
                    ? "Starter practice"
                    : `${versions} exam versions`
                  : "AI exam builder",
                ...(docCount > 0 ? [`${docCount} PDFs`] : []),
              ];
              return (
                <a className="course-card" data-course={course.id} key={course.id} href={courseLink(course.id)}>
                  <div className="course-card-top">
                    <CourseGlyph course={course.id} />
                    {course.code && <span className="course-code">{course.code}</span>}
                  </div>
                  <div className="course-card-body">
                    <h3>{course.title}</h3>
                    {objectiveCount > 0 && (
                      <p className="course-card-desc">
                        {objectiveCount} objectives · {course.term}
                      </p>
                    )}
                  </div>
                  <div className="course-card-footer">
                    <span className="meta-pill">{summaryParts.join(" · ")}</span>
                    <ArrowRight size={16} className="course-card-arrow" aria-hidden="true" />
                  </div>
                </a>
              );
            })}
          </div>
        </section>

        {canChat && (
          <div className="owner-tools">
            <a className="text-link" href="/settings/question-reports">
              Question maintenance
            </a>
          </div>
        )}
      </main>
    </>
  );
}
