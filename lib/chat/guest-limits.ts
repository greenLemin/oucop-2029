import { config } from "@/lib/finals/db";

export const GUEST_OWNER_LIKE = "tutor:%:guest:%";
export const GUEST_CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const GUEST_MAX_THREADS = 3;
export const GUEST_MAX_SKILLS = 3;
export const GUEST_MAX_FILES = 5;
export const GUEST_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const GUEST_MAX_OWNER_BYTES = 15 * 1024 * 1024;
export const GUEST_MAX_EXTRACT_OFFSET = 499;
export const GUEST_MAX_EXTRACT_PAGES = 50;
export const GUEST_MAX_CHUNKS = 500;

export function guestMaxGlobalThreads() {
  return Number(config.FINALS_GUEST_CHAT_MAX_GLOBAL_THREADS) || 1_000;
}

export function guestMaxGlobalSkills() {
  return Number(config.FINALS_GUEST_CHAT_MAX_GLOBAL_SKILLS) || 1_000;
}

export function guestMaxGlobalBytes() {
  return Number(config.FINALS_GUEST_CHAT_MAX_GLOBAL_BYTES) || 256 * 1024 * 1024;
}
