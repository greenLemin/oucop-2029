import type { AttemptState } from "./types";

export type GuestAttemptIdentity = {
  id: string;
  course: string;
  version: string;
  mode: string;
  createdAt: number;
  updatedAt: number;
  deadline: number | null;
  submittedAt: number | null;
};

export type StoredGuestAttempt = {
  id: string;
  course: string;
  version: string | null;
  mode: string;
  created_at: number;
  updated_at: number;
  deadline: number | null;
  submitted_at: number | null;
  state: string;
};

function canonicalState(state: AttemptState) {
  return JSON.stringify({
    questionIds: state.questionIds,
    answers: Object.fromEntries(
      Object.entries(state.answers).sort(([a], [b]) => a.localeCompare(b)),
    ),
    flags: [...state.flags].sort(),
    checked: [...state.checked].sort(),
    cursor: state.cursor,
    requiredFields: state.requiredFields,
  });
}

export async function guestAttemptId(
  userId: string,
  sourceId: string,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${userId}\0guest-attempt-v1\0${sourceId}`),
    ),
  );
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A source record is acknowledged only when the persisted attempt is the same import. */
export function isSameGuestAttempt(
  row: StoredGuestAttempt,
  record: GuestAttemptIdentity,
  state: AttemptState,
  targetId = record.id,
) {
  return (
    row.id === targetId &&
    row.course === record.course &&
    row.version === record.version &&
    row.mode === record.mode &&
    row.created_at === record.createdAt &&
    row.updated_at === record.updatedAt &&
    row.deadline === record.deadline &&
    row.submitted_at === record.submittedAt &&
    canonicalState(JSON.parse(row.state) as AttemptState) ===
      canonicalState(state)
  );
}
