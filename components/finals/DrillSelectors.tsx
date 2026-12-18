"use client";

import { useMemo } from "react";
import type { Objective } from "@/lib/finals/types";

export function ObjectiveDrillSelect({
  objectives,
  value,
  onChange,
}: {
  objectives: Objective[];
  value: string;
  onChange: (nextFocus: string) => void;
}) {
  const topics = useMemo(
    () => [...new Set(objectives.map(({ topic }) => topic))],
    [objectives],
  );

  return (
    <label className="field">
      What to practice
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="mixed">Mixed practice</option>
        {topics.map((topic) => (
          <optgroup key={topic} label={topic}>
            <option value={topic}>All {topic}</option>
            {objectives
              .filter((item) => item.topic === topic)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.id} · {item.title}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

export function CalculationTopicSelect({
  topics,
  value,
  onChange,
}: {
  topics: string[];
  value: string;
  onChange: (nextTopic: string) => void;
}) {
  return (
    <label className="field narrow">
      Calculation topic
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="mixed">Mixed calculations</option>
        {topics.map((topic) => (
          <option key={topic} value={topic}>
            {topic}
          </option>
        ))}
      </select>
    </label>
  );
}
