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
    answers: Object.fromEntries(Object.entries(state.answers).sort(([a], [b]) => a.localeCompare(b))),
    flags: [...state.flags].sort(), checked: [...state.checked].sort(), cursor: state.cursor,
    requiredFields: state.requiredFields,
  });
}

/** A source record is acknowledged only when the persisted attempt is the same import. */
export function isSameGuestAttempt(row: StoredGuestAttempt, record: GuestAttemptIdentity, state: AttemptState) {
  return row.id === record.id && row.course === record.course && row.version === record.version && row.mode === record.mode &&
    row.created_at === record.createdAt && row.updated_at === record.updatedAt && row.deadline === record.deadline &&
    row.submitted_at === record.submittedAt && canonicalState(JSON.parse(row.state) as AttemptState) === canonicalState(state);
}
