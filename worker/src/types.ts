/**
 * Shared environment + Hono context types for the Bite worker.
 *
 * `Env` mirrors the bindings declared in `wrangler.toml`. Whenever you add a
 * new binding or var/secret in wrangler, add it here so it is type-checked
 * across the worker.
 */
export interface Env {
  // Cloudflare bindings
  DB: D1Database;
  FILES: R2Bucket;
  VECTOR_INDEX_MEMORIES: VectorizeIndex;
  VECTOR_INDEX_FILES: VectorizeIndex;

  // Vars (public, set in wrangler.toml [vars])
  OPENROUTER_BASE_URL: string;
  ALLOWED_ORIGINS: string;
  GOOGLE_HEALTH_CLIENT_ID: string;
  GOOGLE_HEALTH_REDIRECT_URI: string;
  GOOGLE_HEALTH_APP_CALLBACK_URL: string;
  /** Must remain false until deployed pre-ledger file vectors are audited or the index is rebuilt. */
  LEGACY_FILE_VECTOR_AUDIT_COMPLETE: string;
  /** Explicit deployment switch; production must be true, tests may isolate the middleware. */
  ABUSE_RATE_LIMIT_ENABLED: string;

  // Secrets (set via `wrangler secret put`)
  OPENROUTER_API_KEY: string;
  FIREBASE_PROJECT_ID: string;
  FIREBASE_CLIENT_EMAIL: string;
  FIREBASE_PRIVATE_KEY: string;
  FILE_ENCRYPTION_MASTER_KEY: string;
  GOOGLE_HEALTH_CLIENT_SECRET: string;
  GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY: string;
  /** HMAC key used to replace raw Firebase UIDs in completed privacy receipts. */
  PRIVACY_SUBJECT_HMAC_KEY: string;
  /** Independent HMAC key for pseudonymous abuse-control subjects. */
  ABUSE_HMAC_KEY: string;
  /** Exact Authorization header configured on the Google Health subscriber. */
  GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION: string;
  /** Previous exact header value accepted only during documented subscriber rotation. */
  GOOGLE_HEALTH_WEBHOOK_PREVIOUS_AUTHORIZATION?: string;
  /** Non-secret label stored with each ciphertext to support controlled rotation. */
  FILE_ENCRYPTION_KEY_ID?: string;
  /** Optional one-generation fallback used only while re-encrypting old objects. */
  FILE_ENCRYPTION_PREVIOUS_KEY_ID?: string;
  FILE_ENCRYPTION_PREVIOUS_MASTER_KEY?: string;
}

/**
 * Hono `Variables` populated by middleware.
 *
 * `uid` and `email` are set by `firebaseAuth()` and are therefore only
 * present on `/v1/*` routes. The request logger runs on all routes (including
 * unauthenticated ones), so it must treat them as possibly-undefined.
 */
export interface Variables {
  uid?: string;
  email?: string;
  requestStartMs?: number;
  /** Server-generated correlation id returned in every response. */
  requestId?: string;
  /** Low-cardinality, non-sensitive operational outcome. */
  outcomeCode?: string;
  /** Firebase ID-token authentication time, Unix seconds. */
  authTime?: number;
  authProvider?: string;
}

export interface AppBindings {
  Bindings: Env;
  Variables: Variables;
}
