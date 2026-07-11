/**
 * Exhaustive privacy classification for every D1 table containing a
 * `firebase_uid` column. Export and deletion code must consume this registry;
 * adding a new user-scoped table without classifying it fails a contract test.
 */
export type PrivacyExportPolicy = "include" | "exclude_operational";

export interface PrivacyTableDefinition {
  readonly table: string;
  readonly exportPolicy: PrivacyExportPolicy;
  /** Fields removed from exported rows before serialization. */
  readonly redactColumns: readonly string[];
  /** Credentials/capabilities that must never appear in a user archive. */
  readonly secretColumns: readonly string[];
  /** Lower values are deleted first; `users` is deliberately last. */
  readonly deletionOrder: number;
}

const define = <T extends readonly PrivacyTableDefinition[]>(definitions: T): T => definitions;

export const PRIVACY_TABLE_REGISTRY = define([
  { table: "privacy_archive_entries", exportPolicy: "exclude_operational", redactColumns: ["r2_key"], secretColumns: [], deletionOrder: 10 },
  { table: "vector_index_records", exportPolicy: "exclude_operational", redactColumns: [], secretColumns: [], deletionOrder: 20 },
  { table: "google_health_sync_seen", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 30 },
  { table: "google_health_webhook_inbox", exportPolicy: "exclude_operational", redactColumns: ["subscription_name_digest", "delivery_digest", "lease_owner"], secretColumns: ["subscription_name_digest", "delivery_digest", "lease_owner"], deletionOrder: 31 },
  { table: "google_health_device_caches", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 32 },
  { table: "google_health_sync_quarantine", exportPolicy: "exclude_operational", redactColumns: [], secretColumns: [], deletionOrder: 35 },
  { table: "google_health_sync_checkpoints", exportPolicy: "include", redactColumns: ["page_token", "lease_owner"], secretColumns: ["page_token", "lease_owner"], deletionOrder: 40 },
  { table: "google_health_oauth_attempts", exportPolicy: "include", redactColumns: ["state_hash", "encrypted_code_verifier"], secretColumns: ["state_hash", "encrypted_code_verifier"], deletionOrder: 50 },
  { table: "google_health_connections", exportPolicy: "include", redactColumns: ["encrypted_access_token", "encrypted_refresh_token"], secretColumns: ["encrypted_access_token", "encrypted_refresh_token"], deletionOrder: 60 },
  { table: "request_log", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 70 },
  { table: "tool_calls", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 80 },
  { table: "artifacts", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 90 },
  { table: "messages", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 100 },
  { table: "threads", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 110 },
  { table: "biomarkers", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 120 },
  { table: "lab_reports", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 130 },
  { table: "strength_sets", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 140 },
  { table: "strength_sessions", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 150 },
  { table: "workouts", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 160 },
  { table: "plans", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 170 },
  { table: "journal_tags", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 180 },
  { table: "food_entries", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 190 },
  { table: "drinks", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 200 },
  { table: "weight_entries", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 210 },
  { table: "activity_status", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 220 },
  { table: "cycle_entries", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 230 },
  { table: "health_observations", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 240 },
  { table: "health_civil_observations", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 245 },
  { table: "bio_age_snapshots", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 250 },
  { table: "memories", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 260 },
  { table: "check_ins", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 270 },
  { table: "schedules", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 280 },
  { table: "files", exportPolicy: "include", redactColumns: ["r2_key", "upload_claim_token", "analysis_claim_token"], secretColumns: ["upload_claim_token", "analysis_claim_token"], deletionOrder: 290 },
  { table: "privacy_jobs", exportPolicy: "exclude_operational", redactColumns: ["archive_manifest_r2_key"], secretColumns: [], deletionOrder: 300 },
  { table: "users", exportPolicy: "include", redactColumns: [], secretColumns: [], deletionOrder: 1000 },
] as const);

export type PrivacyTableName = (typeof PRIVACY_TABLE_REGISTRY)[number]["table"];

export const PRIVACY_TABLE_BY_NAME: ReadonlyMap<PrivacyTableName, PrivacyTableDefinition> =
  new Map(PRIVACY_TABLE_REGISTRY.map((entry) => [entry.table, entry]));

export const LEGACY_USER_SCOPED_TABLE_COUNT = 31;
