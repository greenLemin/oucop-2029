"use client";

import { useEffect, useRef, useState } from "react";
import { useAnnounce } from "@/components/a11y/LiveAnnouncer";

export function TimeRemaining({ deadline, serverTime }: { deadline: number; serverTime: number }) {
  const announce = useAnnounce();
  const [time, setTime] = useState(serverTime);
  const initialSeconds = Math.max(0, Math.ceil((deadline - serverTime) / 1000));
  const milestones = useRef({
    deadline,
    fiveMin: initialSeconds < 300,
    oneMin: initialSeconds < 60,
    ended: false,
  });

  useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(() => {
      const current = serverTime + performance.now() - start;
      setTime(current);
      if (current >= deadline) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [deadline, serverTime]);

  const seconds = Math.max(0, Math.ceil((deadline - time) / 1000));

  useEffect(() => {
    if (milestones.current.deadline !== deadline) {
      milestones.current = {
        deadline,
        fiveMin: seconds < 300,
        oneMin: seconds < 60,
        ended: false,
      };
    }

    if (seconds === 0) {
      if (!milestones.current.ended) {
        milestones.current.ended = true;
        milestones.current.oneMin = true;
        milestones.current.fiveMin = true;
        announce("Time ended", "assertive");
      }
    } else if (seconds <= 60) {
      if (!milestones.current.oneMin) {
        milestones.current.oneMin = true;
        milestones.current.fiveMin = true;
        announce("1 minute remaining.", "polite");
      }
    } else if (seconds <= 300) {
      if (!milestones.current.fiveMin) {
        milestones.current.fiveMin = true;
        announce("5 minutes remaining.", "polite");
      }
    }
  }, [deadline, seconds, announce]);

  if (seconds === 0) return <span>Time ended</span>;
  return <span className="resume-timer">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")} remaining</span>;
}
