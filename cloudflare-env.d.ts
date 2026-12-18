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
  }
}
