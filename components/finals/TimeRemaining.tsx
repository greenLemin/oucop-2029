"use client";

import { useEffect, useState } from "react";

export function TimeRemaining({
  deadline,
  serverTime,
}: {
  deadline: number;
  serverTime: number;
}) {
  const [time, setTime] = useState(serverTime);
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
  if (seconds === 0) return <span>Time ended</span>;
  return (
    <span>
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}{" "}
      remaining
    </span>
  );
}
