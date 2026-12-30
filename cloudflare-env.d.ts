declare namespace Cloudflare {
  interface Env {
    COURSE_PDFS: R2Bucket;
    SUPABASE_URL: string;
    SUPABASE_PUBLISHABLE_KEY: string;
    SUPABASE_SECRET_KEY: string;
    OU_LITELLM_BASE_URL: string;
    OU_LITELLM_API_KEY: string;
    FINALS_EMBEDDING_ENDPOINT: string;
    FINALS_EMBEDDING_MODEL: string;
    FINALS_EMBEDDING_DIMENSIONS: string;

    // Signing and rate-limit secrets (FINALS_GUEST_SIGNING_KEY_PREVIOUS is optional for rotation)
    FINALS_GUEST_SIGNING_KEY?: string;
    FINALS_GUEST_SIGNING_KEY_PREVIOUS?: string;
    FINALS_RATE_LIMIT_KEY?: string;

    // Optional AI rate-limit and concurrency overrides
    FINALS_AI_ANON_PER_MINUTE?: string;
    FINALS_AI_ANON_IP_PER_MINUTE?: string;
    FINALS_AI_ANON_GLOBAL_PER_MINUTE?: string;
    FINALS_AI_USER_PER_MINUTE?: string;
    FINALS_AI_IP_PER_MINUTE?: string;
    FINALS_AI_GLOBAL_PER_MINUTE?: string;
    FINALS_AI_ANON_CONCURRENT?: string;
    FINALS_AI_ANON_IP_CONCURRENT?: string;
    FINALS_AI_ANON_GLOBAL_CONCURRENT?: string;
    FINALS_AI_USER_CONCURRENT?: string;
    FINALS_AI_IP_CONCURRENT?: string;
    FINALS_AI_GLOBAL_CONCURRENT?: string;
    FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS?: string;

    // Optional guest tutor chat write rate-limit and global quota overrides
    FINALS_GUEST_CHAT_WRITES_USER_PER_MINUTE?: string;
    FINALS_GUEST_CHAT_WRITES_IP_PER_MINUTE?: string;
    FINALS_GUEST_CHAT_WRITES_GLOBAL_PER_MINUTE?: string;
    FINALS_GUEST_CHAT_MAX_GLOBAL_THREADS?: string;
    FINALS_GUEST_CHAT_MAX_GLOBAL_SKILLS?: string;
    FINALS_GUEST_CHAT_MAX_GLOBAL_BYTES?: string;
    FINALS_GUEST_CHAT_MAX_GLOBAL_CHUNKS?: string;
    FINALS_GUEST_CHAT_MAX_GLOBAL_CHUNK_CHARS?: string;
    FINALS_GUEST_CHAT_MAX_GLOBAL_MESSAGES?: string;
    FINALS_GUEST_CHAT_MAX_GLOBAL_MESSAGE_CHARS?: string;

    // Optional signed-in tutor chat write rate-limit and quota overrides
    FINALS_TUTOR_CHAT_WRITES_USER_PER_MINUTE?: string;
    FINALS_TUTOR_CHAT_WRITES_IP_PER_MINUTE?: string;
    FINALS_TUTOR_CHAT_WRITES_GLOBAL_PER_MINUTE?: string;
    FINALS_TUTOR_CHAT_MAX_THREADS?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_THREADS?: string;
    FINALS_TUTOR_CHAT_MAX_SKILLS?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_SKILLS?: string;
    FINALS_TUTOR_CHAT_MAX_FILES?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_FILES?: string;
    FINALS_TUTOR_CHAT_MAX_FILE_BYTES?: string;
    FINALS_TUTOR_CHAT_MAX_OWNER_BYTES?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_BYTES?: string;
    FINALS_TUTOR_CHAT_MAX_EXTRACT_PAGES?: string;
    FINALS_TUTOR_CHAT_MAX_ATTACHMENT_CHUNKS?: string;
    FINALS_TUTOR_CHAT_MAX_CHUNKS?: string;
    FINALS_TUTOR_CHAT_MAX_CHUNK_CHARS?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNKS?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNK_CHARS?: string;
    FINALS_TUTOR_CHAT_MAX_MESSAGE_CHARS?: string;
    FINALS_TUTOR_CHAT_MAX_STUDY_CONTEXT_CHARS?: string;
    FINALS_TUTOR_CHAT_MAX_MESSAGES?: string;
    FINALS_TUTOR_CHAT_MAX_TRANSCRIPT_CHARS?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGES?: string;
    FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGE_CHARS?: string;
    FINALS_TUTOR_CHAT_MAX_ANSWER_CHARS?: string;
    FINALS_TUTOR_CHAT_MAX_REASONING_CHARS?: string;

    // Optional guided-learning model overrides
    GUIDED_LEARNING_TEXT_MODEL?: string;
    GUIDED_LEARNING_TEXT_PROFILE?: string;
    GUIDED_LEARNING_TEXT_ALTERNATE?: string;
    GUIDED_LEARNING_TEXT_ALTERNATE_PROFILE?: string;

    // Optional chat model and embedding settings
    FINALS_CHAT_MODEL_ALIASES?: string;
    FINALS_CHAT_EMBEDDING_MODEL?: string;
    FINALS_CHAT_EMBEDDING_FALLBACK?: string;

    // Optional feature flags
    FINALS_AI_ALTERNATE_ENABLED?: string;
    FINALS_LIVE_AI?: string;
    FINALS_PRIVATE_CHAT?: string;
    FINALS_MAINTENANCE?: string;
    FINALS_QUESTION_REPORT_AUTO?: string;
    FINALS_STORAGE_GC_DRY_RUN?: string;

    // Optional guest question report daily rate-limit and pending cap overrides
    FINALS_GUEST_REPORT_IP_PER_DAY?: string;
    FINALS_GUEST_REPORT_GLOBAL_PER_DAY?: string;
    FINALS_GUEST_REPORT_MAX_PENDING_SNAPSHOTS?: string;

    // Optional guest AI step storage cap and rate-limit overrides
    FINALS_GUEST_STEPS_MAX_PER_SESSION?: string;
    FINALS_GUEST_STEPS_MAX_GLOBAL_ROWS?: string;
    FINALS_GUEST_STEPS_MAX_GLOBAL_BYTES?: string;
    FINALS_GUEST_STEPS_IP_PER_MINUTE?: string;
    FINALS_GUEST_STEPS_IP_PER_DAY?: string;

    // Optional observability and alerting settings
    ALERT_WEBHOOK_URL?: string;
    APP_VERSION?: string;

    // Optional Sentry Worker error reporting and release metadata bindings
    CF_VERSION_METADATA?: WorkerVersionMetadata;
    SENTRY_DSN?: string;
    SENTRY_ENVIRONMENT?: string;
    SENTRY_RELEASE?: string;
  }
}
