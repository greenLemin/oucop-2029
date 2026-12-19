import { config, db } from "./db";
import { builderModelProfiles } from "./tutor-ai";

export type BuilderProfile = ReturnType<typeof builderModelProfiles>[number];
export const builderPolicyVersion = 2;
const canaryTtlMs = 7 * 24 * 60 * 60 * 1000;

function canaryReasoningProfile(profile: BuilderProfile) {
  return profile.reasoningOptions ? "thinking-off" : "default";
}

function canaryProfileKey(
  name: "primary" | "alternate",
  profile: BuilderProfile,
) {
  return [name, profile.model, canaryReasoningProfile(profile)].join(":");
}

export function canarySampleHash(
  cycle: number,
  course: string,
  objectiveId: string,
) {
  return [builderPolicyVersion, cycle, course, objectiveId].join(":");
}

export async function recordCanary(
  name: "primary" | "alternate",
  profile: BuilderProfile,
  cycle: number,
  sampleHash: string,
  passed: boolean,
) {
  const key = canaryProfileKey(name, profile);
  const now = Date.now();
  const prior = await db()
    .prepare(
      "SELECT streak,sample_hash FROM finals_builder_canaries WHERE profile_key=?",
    )
    .bind(key)
    .first<{ streak: number; sample_hash: string }>();
  const streak =
    passed && prior?.sample_hash !== sampleHash
      ? (prior?.streak ?? 0) + 1
      : passed
        ? (prior?.streak ?? 1)
        : 0;
  const expiresAt = streak >= 3 ? now + canaryTtlMs : 0;
  await db()
    .prepare(
      `INSERT INTO finals_builder_canaries
    (profile_key,model,reasoning_profile,policy_version,streak,sample_hash,last_passed_at,last_failed_at,expires_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(profile_key) DO UPDATE SET model=excluded.model,reasoning_profile=excluded.reasoning_profile,
      policy_version=excluded.policy_version,streak=excluded.streak,sample_hash=excluded.sample_hash,
      last_passed_at=excluded.last_passed_at,last_failed_at=excluded.last_failed_at,
      expires_at=excluded.expires_at,updated_at=excluded.updated_at`,
    )
    .bind(
      key,
      profile.model,
      canaryReasoningProfile(profile),
      builderPolicyVersion,
      streak,
      sampleHash,
      passed ? now : null,
      passed ? null : now,
      expiresAt,
      now,
    )
    .run();
  return { streak, eligible: streak >= 3 && expiresAt > now, cycle };
}

export async function resolveBuilderProfiles() {
  const options = builderModelProfiles(true);
  const alternate = options[1];
  if (!alternate || config.FINALS_AI_ALTERNATE_ENABLED !== "true")
    return [options[0]];
  try {
    const row = await db()
      .prepare(
        "SELECT streak,policy_version,expires_at FROM finals_builder_canaries WHERE profile_key=?",
      )
      .bind(canaryProfileKey("alternate", alternate))
      .first<{
        streak: number;
        policy_version: number;
        expires_at: number;
      }>();
    if (
      row &&
      (row.streak ?? 0) >= 3 &&
      row.policy_version === builderPolicyVersion &&
      (row.expires_at ?? 0) > Date.now()
    )
      return options;
  } catch {
    // The primary remains available when the optional promotion gate cannot be read.
  }
  return [options[0]];
}
