import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

/**
 * Bite D1 schema.
 *
 * Conventions:
 * - `firebase_uid` is the source of truth for user identity (verified by the
 *   Firebase JWT middleware) and appears on every user-scoped table.
 * - All ids are server-generated UUIDs (text), except `request_log` which uses
 *   an autoincrement integer for high-throughput append-only logging.
 * - Timestamps are stored as Unix epoch milliseconds (integer) for simple
 *   sorting and JSON serialization.
 * - Free-form structured data is stored as JSON text in `*JSON` columns.
 */

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------
export const users = sqliteTable("users", {
  firebaseUid: text("firebase_uid").primaryKey(),
  email: text("email"),
  displayName: text("display_name"),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
  // Optional profile fields. The iOS app is the canonical source for these —
  // the worker uses them as context for tools (`getProfile`).
  // Stored as a JSON blob to avoid an avalanche of nullable columns.
  profileJSON: text("profile_json"),
  profileUpdatedAt: integer("profile_updated_at", { mode: "number" }),
  civilTimeZoneId: text("civil_time_zone_id"),
});

// ---------------------------------------------------------------------------
// health_observations — immutable, source-attributed Apple/Google facts
// ---------------------------------------------------------------------------
export const healthObservations = sqliteTable("health_observations", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  provider: text("provider").notNull(),
  sourceFamily: text("source_family").notNull(),
  sourceOriginId: text("source_origin_id").notNull(),
  sourceApp: text("source_app").notNull(),
  deviceModel: text("device_model"),
  recordingMethod: text("recording_method").notNull(),
  providerField: text("provider_field").notNull(),
  measurementProtocol: text("measurement_protocol").notNull(),
  measurementWindowSeconds: integer("measurement_window_seconds"),
  physiologicalContext: text("physiological_context").notNull(),
  providerAlgorithmVersion: text("provider_algorithm_version"),
  externalId: text("external_id").notNull(),
  revision: integer("revision").notNull(),
  metric: text("metric").notNull(),
  statistic: text("statistic").notNull(),
  value: real("value"),
  unit: text("unit").notNull(),
  granularity: text("granularity").notNull(),
  physicalStartAt: integer("physical_start_at", { mode: "number" }).notNull(),
  physicalEndAt: integer("physical_end_at", { mode: "number" }).notNull(),
  // Present for session children such as sleep stages. Reconciliation uses
  // the parent session boundary so a crossing-window session is atomic.
  providerSessionEndAt: integer("provider_session_end_at", { mode: "number" }),
  timeZoneStartId: text("time_zone_start_id"),
  timeZoneEndId: text("time_zone_end_id"),
  localOffsetStartMinutes: integer("local_offset_start_minutes").notNull(),
  localOffsetEndMinutes: integer("local_offset_end_minutes").notNull(),
  civilDate: text("civil_date").notNull(),
  capturedAt: integer("captured_at", { mode: "number" }).notNull(),
  syncedAt: integer("synced_at", { mode: "number" }),
  ingestedAt: integer("ingested_at", { mode: "number" }).notNull(),
  sampleCount: integer("sample_count"),
  expectedSampleCount: integer("expected_sample_count"),
  missingReason: text("missing_reason"),
  deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
  qualityFlagsJSON: text("quality_flags_json").notNull().default("[]"),
  providerMetadataJSON: text("provider_metadata_json").notNull().default("{}"),
  payloadDigest: text("payload_digest").notNull(),
}, (table) => [
  uniqueIndex("health_observation_revision_unique").on(
    table.firebaseUid, table.provider, table.externalId, table.providerField, table.revision
  ),
  index("health_observation_metric_time_idx").on(
    table.firebaseUid, table.metric, table.physicalStartAt
  ),
]);

// Daily provider facts whose official contract contains a user civil Date but
// no physical instant or UTC offset. Keeping them separate prevents fabricated
// midnight timestamps and makes temporal semantics explicit.
export const healthCivilObservations = sqliteTable("health_civil_observations", {
  id: text("id").primaryKey(), firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  provider: text("provider").notNull(), sourceFamily: text("source_family").notNull(),
  sourceOriginId: text("source_origin_id").notNull(), sourceApp: text("source_app").notNull(),
  deviceModel: text("device_model"), recordingMethod: text("recording_method").notNull(),
  providerField: text("provider_field").notNull(), measurementProtocol: text("measurement_protocol").notNull(),
  physiologicalContext: text("physiological_context").notNull(), providerAlgorithmVersion: text("provider_algorithm_version"),
  externalId: text("external_id").notNull(), revision: integer("revision").notNull(), metric: text("metric").notNull(),
  statistic: text("statistic").notNull(), value: real("value"), unit: text("unit").notNull(), civilDate: text("civil_date").notNull(),
  syncedAt: integer("synced_at", { mode: "number" }).notNull(), ingestedAt: integer("ingested_at", { mode: "number" }).notNull(),
  missingReason: text("missing_reason"), deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
  qualityFlagsJSON: text("quality_flags_json").notNull().default("[]"), payloadDigest: text("payload_digest").notNull(),
  providerMetadataJSON: text("provider_metadata_json").notNull().default("{}"),
}, (table) => [
  uniqueIndex("health_civil_observation_revision_unique").on(table.firebaseUid, table.provider, table.externalId, table.providerField, table.revision),
  index("health_civil_observation_metric_date_idx").on(table.firebaseUid, table.metric, table.civilDate),
]);

// ---------------------------------------------------------------------------
// Google Health OAuth — one-time authorization attempts + encrypted connection
// ---------------------------------------------------------------------------
export const googleHealthOauthAttempts = sqliteTable("google_health_oauth_attempts", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  stateHash: text("state_hash").notNull().unique(),
  encryptedCodeVerifier: text("encrypted_code_verifier").notNull(),
  requestedScopesJSON: text("requested_scopes_json").notNull(),
  status: text("status").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
  expiresAt: integer("expires_at", { mode: "number" }).notNull(),
  claimedAt: integer("claimed_at", { mode: "number" }),
  completedAt: integer("completed_at", { mode: "number" }),
  errorCode: text("error_code"),
}, (table) => [
  index("google_health_oauth_attempt_uid_status_idx").on(table.firebaseUid, table.status),
  index("google_health_oauth_attempt_expiry_idx").on(table.expiresAt),
  uniqueIndex("google_health_oauth_one_pending_per_user_idx")
    .on(table.firebaseUid)
    .where(sql`${table.status} = 'pending'`),
]);

export const googleHealthConnections = sqliteTable("google_health_connections", {
  firebaseUid: text("firebase_uid").primaryKey().references(() => users.firebaseUid),
  healthUserId: text("health_user_id").notNull().unique(),
  encryptedAccessToken: text("encrypted_access_token").notNull(),
  encryptedRefreshToken: text("encrypted_refresh_token").notNull(),
  accessTokenExpiresAt: integer("access_token_expires_at", { mode: "number" }).notNull(),
  grantedScopesJSON: text("granted_scopes_json").notNull(),
  status: text("status").notNull(),
  tokenVersion: integer("token_version").notNull().default(1),
  connectedAt: integer("connected_at", { mode: "number" }).notNull(),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  lastRefreshAt: integer("last_refresh_at", { mode: "number" }),
  lastSyncAt: integer("last_sync_at", { mode: "number" }),
  errorCode: text("error_code"),
  revocationRequestedAt: integer("revocation_requested_at", { mode: "number" }),
});

// Privacy-minimized cache of Google Health's paired-device inventory. The
// normalized JSON deliberately excludes hardware addresses and raw payloads.
export const googleHealthDeviceCaches = sqliteTable("google_health_device_caches", {
  firebaseUid: text("firebase_uid").primaryKey().references(() => users.firebaseUid),
  devicesJSON: text("devices_json").notNull(),
  fetchedAt: integer("fetched_at", { mode: "number" }).notNull(),
  expiresAt: integer("expires_at", { mode: "number" }).notNull(),
});

export const googleHealthWebhookInbox = sqliteTable("google_health_webhook_inbox", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  deliveryDigest: text("delivery_digest").notNull().unique(),
  subscriptionNameDigest: text("subscription_name_digest").notNull(),
  dataType: text("data_type").notNull(),
  operation: text("operation").notNull(),
  windowStartAt: integer("window_start_at", { mode: "number" }),
  windowEndAt: integer("window_end_at", { mode: "number" }),
  status: text("status").notNull().default("pending"),
  attemptCount: integer("attempt_count").notNull().default(0),
  nextAttemptAt: integer("next_attempt_at", { mode: "number" }).notNull(),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "number" }),
  receivedAt: integer("received_at", { mode: "number" }).notNull(),
  completedAt: integer("completed_at", { mode: "number" }),
  errorCode: text("error_code"),
}, (table) => [
  index("google_health_webhook_due_idx").on(table.status, table.nextAttemptAt, table.leaseExpiresAt, table.receivedAt),
  index("google_health_webhook_owner_idx").on(table.firebaseUid, table.receivedAt),
]);

// Durable, resumable fixed-window scans of Google Health v4 raw data. A page
// token is only valid for the exact same query, so the window bounds remain
// pinned until the final page has been persisted and reconciled.
export const googleHealthSyncCheckpoints = sqliteTable("google_health_sync_checkpoints", {
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  dataType: text("data_type").notNull(),
  highWatermarkAt: integer("high_watermark_at", { mode: "number" }),
  scanId: text("scan_id"),
  windowStartAt: integer("window_start_at", { mode: "number" }),
  windowEndAt: integer("window_end_at", { mode: "number" }),
  pageToken: text("page_token"),
  status: text("status").notNull().default("idle"),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "number" }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  nextAttemptAt: integer("next_attempt_at", { mode: "number" }),
  nextPollAt: integer("next_poll_at", { mode: "number" }),
  lastSuccessAt: integer("last_success_at", { mode: "number" }),
  lastErrorCode: text("last_error_code"),
  quarantinedCount: integer("quarantined_count").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.firebaseUid, table.dataType] }),
  index("google_health_sync_due_idx").on(table.status, table.nextAttemptAt, table.nextPollAt),
  index("google_health_sync_lease_idx").on(table.leaseExpiresAt),
]);

export const googleHealthSyncQuarantine = sqliteTable("google_health_sync_quarantine", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  dataType: text("data_type").notNull(), scanId: text("scan_id").notNull(),
  pageToken: text("page_token"), pointName: text("point_name"), errorCode: text("error_code").notNull(),
  payloadDigest: text("payload_digest").notNull(), firstSeenAt: integer("first_seen_at", { mode: "number" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "number" }).notNull(), occurrenceCount: integer("occurrence_count").notNull().default(1),
}, (table) => [
  uniqueIndex("google_health_sync_quarantine_unique").on(table.firebaseUid, table.dataType, table.scanId, table.payloadDigest),
  index("google_health_sync_quarantine_user_time_idx").on(table.firebaseUid, table.lastSeenAt),
]);

// Membership accumulated across every page in a fixed-window scan. It is
// deleted only after the final-page absence reconciliation has completed.
export const googleHealthSyncSeen = sqliteTable("google_health_sync_seen", {
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  dataType: text("data_type").notNull(),
  scanId: text("scan_id").notNull(),
  externalId: text("external_id").notNull(),
  providerField: text("provider_field").notNull(),
}, (table) => [
  primaryKey({ columns: [table.firebaseUid, table.dataType, table.scanId, table.externalId, table.providerField] }),
  index("google_health_sync_seen_scan_idx").on(table.firebaseUid, table.dataType, table.scanId),
]);

// ---------------------------------------------------------------------------
// threads
// ---------------------------------------------------------------------------
export const threads = sqliteTable("threads", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  title: text("title").notNull(),
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
  lastMessageAt: integer("last_message_at", { mode: "number" }).notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------
export const messages = sqliteTable("messages", {
  id: text("id").primaryKey(),
  threadId: text("thread_id")
    .notNull()
    .references(() => threads.id),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  // role: 'user' | 'assistant' | 'system' | 'tool'
  role: text("role").notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// artifacts
// ---------------------------------------------------------------------------
export const artifacts = sqliteTable("artifacts", {
  id: text("id").primaryKey(),
  messageId: text("message_id")
    .notNull()
    .references(() => messages.id),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  type: text("type").notNull(),
  payloadJSON: text("payload_json").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// memories
// ---------------------------------------------------------------------------
export const memories = sqliteTable("memories", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  category: text("category").notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// plans
// ---------------------------------------------------------------------------
export const plans = sqliteTable("plans", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  title: text("title").notNull(),
  goal: text("goal").notNull(),
  weeks: integer("weeks").notNull(),
  payloadJSON: text("payload_json").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// workouts
// ---------------------------------------------------------------------------
export const workouts = sqliteTable("workouts", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  planId: text("plan_id").references(() => plans.id),
  title: text("title").notNull(),
  scheduledAt: integer("scheduled_at", { mode: "number" }).notNull(),
  completedAt: integer("completed_at", { mode: "number" }),
  payloadJSON: text("payload_json").notNull(),
});

// ---------------------------------------------------------------------------
// lab_reports
// ---------------------------------------------------------------------------
export const labReports = sqliteTable("lab_reports", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  fileId: text("file_id"),
  title: text("title").notNull(),
  takenAt: integer("taken_at", { mode: "number" }).notNull(),
  specimenDateKnown: integer("specimen_date_known", { mode: "boolean" }).notNull().default(false),
  specimenDateEvidence: text("specimen_date_evidence"),
  sourceUrl: text("source_url"),
  confidence: real("confidence"),
  // Pipeline status: 'pending' | 'extracting' | 'parsing' | 'ready' | 'failed'
  status: text("status").notNull().default("pending"),
  errorMessage: text("error_message"),
  createdAt: integer("created_at", { mode: "number" }).notNull().default(0),
});

// ---------------------------------------------------------------------------
// biomarkers
// ---------------------------------------------------------------------------
export const biomarkers = sqliteTable("biomarkers", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  labReportId: text("lab_report_id")
    .notNull()
    .references(() => labReports.id),
  name: text("name").notNull(),
  // Optional human-readable group: 'Lipids' | 'Inflammation' | 'Metabolic' | ...
  category: text("category"),
  value: real("value").notNull(),
  unit: text("unit").notNull(),
  refLow: real("ref_low"),
  refHigh: real("ref_high"),
  status: text("status"),
  takenAt: integer("taken_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// check_ins
// ---------------------------------------------------------------------------
export const checkIns = sqliteTable("check_ins", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  prompt: text("prompt").notNull(),
  cadence: text("cadence").notNull(),
  nextFireAt: integer("next_fire_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// schedules
// ---------------------------------------------------------------------------
export const schedules = sqliteTable("schedules", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  kind: text("kind").notNull(),
  payloadJSON: text("payload_json").notNull(),
  nextFireAt: integer("next_fire_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// files
// ---------------------------------------------------------------------------
export const files = sqliteTable("files", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  r2Key: text("r2_key").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  uploadedAt: integer("uploaded_at", { mode: "number" }).notNull(),
  // pending -> uploading -> stored. Legacy rows migrate to stored so an old
  // object can never be overwritten through the upload proxy.
  uploadState: text("upload_state").notNull().default("stored"),
  uploadStartedAt: integer("upload_started_at", { mode: "number" }),
  uploadClaimToken: text("upload_claim_token"),
  // idle -> analyzing -> ready | failed. The claim token fences stale workers
  // so a retry cannot create duplicate reports or overwrite newer state.
  analysisState: text("analysis_state").notNull().default("idle"),
  analysisStartedAt: integer("analysis_started_at", { mode: "number" }),
  analysisClaimToken: text("analysis_claim_token"),
  analysisLabReportId: text("analysis_lab_report_id"),
});

// ---------------------------------------------------------------------------
// food_entries
// ---------------------------------------------------------------------------
export const foodEntries = sqliteTable("food_entries", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  // Source thread/message that produced this entry, when applicable.
  threadId: text("thread_id"),
  messageId: text("message_id"),
  // Free-form user text describing the meal (e.g. "two eggs + toast").
  text: text("text").notNull(),
  // LLM-extracted dish name ("Avocado toast w/ eggs").
  dishName: text("dish_name"),
  // Macros — kcal as integer, grams as real.
  kcal: integer("kcal"),
  protein: real("protein"),
  carbs: real("carbs"),
  fat: real("fat"),
  fiber: real("fiber"),
  // Categorical labels used by the food_cart artifact.
  mealLabel: text("meal_label"), // 'breakfast' | 'lunch' | 'dinner' | 'snack'
  badge: text("badge"), // short tag, e.g. "high-protein"
  whyItsGood: text("why_its_good"),
  portionLabel: text("portion_label"),
  photoFileId: text("photo_file_id"),
  correctionText: text("correction_text"),
  // Day truncation for fast range queries — UTC midnight ms of the entry day.
  dayStart: integer("day_start", { mode: "number" }).notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// drinks (V2 — hydration + caffeine)
// ---------------------------------------------------------------------------
export const drinks = sqliteTable("drinks", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  // 'water' | 'caffeine'
  kind: text("kind").notNull(),
  volumeMl: real("volume_ml"),
  caffeineMg: real("caffeine_mg"),
  label: text("label"),
  timestamp: integer("timestamp", { mode: "number" }).notNull(),
  dayStart: integer("day_start", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// activity_status (V2 — Active / Sick / Injured / On Break, append-only)
// ---------------------------------------------------------------------------
export const activityStatus = sqliteTable("activity_status", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  // 'active' | 'sick' | 'injured' | 'on_break'
  kind: text("kind").notNull(),
  startedAt: integer("started_at", { mode: "number" }).notNull(),
  note: text("note"),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// cycle_entries (V2 — menstrual cycle tracking)
// ---------------------------------------------------------------------------
export const cycleEntries = sqliteTable("cycle_entries", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  // UTC midnight ms of the entry day; one (uid, date, source) combination.
  date: integer("date", { mode: "number" }).notNull(),
  // 0 none / 1 light / 2 medium / 3 heavy
  flowLevel: integer("flow_level").notNull(),
  symptomsJSON: text("symptoms_json").notNull().default("[]"),
  // 'manual' | 'healthkit'
  source: text("source").notNull().default("manual"),
});

// ---------------------------------------------------------------------------
// strength_sessions + strength_sets (V2 — workout tracker)
// ---------------------------------------------------------------------------
export const strengthSessions = sqliteTable("strength_sessions", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  workoutArtifactId: text("workout_artifact_id"),
  title: text("title").notNull(),
  startedAt: integer("started_at", { mode: "number" }).notNull(),
  completedAt: integer("completed_at", { mode: "number" }),
});

export const strengthSets = sqliteTable("strength_sets", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  sessionId: text("session_id")
    .notNull()
    .references(() => strengthSessions.id),
  exerciseName: text("exercise_name").notNull(),
  setIndex: integer("set_index").notNull(),
  weightLb: real("weight_lb").notNull().default(0),
  reps: integer("reps").notNull().default(0),
  completedAt: integer("completed_at", { mode: "number" }),
});

// ---------------------------------------------------------------------------
// bio_age_snapshots (V2 — Biological Age cache)
// ---------------------------------------------------------------------------
export const bioAgeSnapshots = sqliteTable("bio_age_snapshots", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  computedAt: integer("computed_at", { mode: "number" }).notNull(),
  chronologicalAge: integer("chronological_age").notNull(),
  biologicalAge: real("biological_age").notNull(),
  confidence: real("confidence").notNull(),
  breakdownJSON: text("breakdown_json").notNull(),
  modelId: text("model_id").notNull().default("legacy-heuristic-v0"),
  modelVersion: integer("model_version").notNull().default(0),
  sourceLabReportId: text("source_lab_report_id"),
  inputDigest: text("input_digest"),
});

// ---------------------------------------------------------------------------
// journal_tags (V2 — habit-impact correlation source data)
// ---------------------------------------------------------------------------
export const journalTags = sqliteTable("journal_tags", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  entryRefId: text("entry_ref_id").notNull(),
  // 'food' | 'weight' | 'manual'
  entryKind: text("entry_kind").notNull(),
  tag: text("tag").notNull(),
  // 'lifestyle' | 'medical' | 'health_status' | 'supplements'
  category: text("category").notNull(),
  // 'auto' | 'manual'
  source: text("source").notNull().default("auto"),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// weight_entries
// ---------------------------------------------------------------------------
export const weightEntries = sqliteTable("weight_entries", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  weightKg: real("weight_kg").notNull(),
  recordedAt: integer("recorded_at", { mode: "number" }).notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// tool_calls
// ---------------------------------------------------------------------------
export const toolCalls = sqliteTable("tool_calls", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid")
    .notNull()
    .references(() => users.firebaseUid),
  threadId: text("thread_id").references(() => threads.id),
  tool: text("tool").notNull(),
  argsJSON: text("args_json").notNull(),
  resultJSON: text("result_json").notNull(),
  latencyMs: integer("latency_ms").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// request_log
// ---------------------------------------------------------------------------
export const requestLog = sqliteTable("request_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  firebaseUid: text("firebase_uid"),
  path: text("path").notNull(),
  method: text("method").notNull(),
  status: integer("status").notNull(),
  latencyMs: integer("latency_ms").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
});

// Durable fixed-window counters. subjectDigest is an HMAC pseudonym; the raw
// Firebase UID or client IP never enters this operational table.
export const abuseRateLimits = sqliteTable("abuse_rate_limits", {
  namespace: text("namespace").notNull(),
  subjectDigest: text("subject_digest").notNull(),
  windowStart: integer("window_start", { mode: "number" }).notNull(),
  requestCount: integer("request_count").notNull(),
  expiresAt: integer("expires_at", { mode: "number" }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.namespace, table.subjectDigest, table.windowStart] }),
  index("abuse_rate_limits_expiry_idx").on(table.expiresAt),
]);

// ---------------------------------------------------------------------------
// privacy jobs + archive manifest entries
// ---------------------------------------------------------------------------
export const privacyJobs = sqliteTable("privacy_jobs", {
  id: text("id").primaryKey(),
  // No FK: a deletion receipt remains retryable after the users row is gone.
  firebaseUid: text("firebase_uid"),
  subjectDigest: text("subject_digest").notNull(),
  kind: text("kind").notNull(),
  status: text("status").notNull(),
  stage: text("stage").notNull(),
  idempotencyKeyHash: text("idempotency_key_hash").notNull(),
  cursorJSON: text("cursor_json"),
  resultJSON: text("result_json"),
  archiveManifestR2Key: text("archive_manifest_r2_key"),
  archiveExpiresAt: integer("archive_expires_at", { mode: "number" }),
  attemptCount: integer("attempt_count").notNull().default(0),
  requestedAt: integer("requested_at", { mode: "number" }).notNull(),
  startedAt: integer("started_at", { mode: "number" }),
  heartbeatAt: integer("heartbeat_at", { mode: "number" }),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "number" }),
  nextAttemptAt: integer("next_attempt_at", { mode: "number" }),
  emptySweepCount: integer("empty_sweep_count").notNull().default(0),
  completedAt: integer("completed_at", { mode: "number" }),
  errorCode: text("error_code"),
}, (table) => [
  uniqueIndex("privacy_job_idempotency_unique_idx").on(
    table.subjectDigest, table.kind, table.idempotencyKeyHash
  ),
  index("privacy_job_dispatch_idx").on(
    table.status, table.nextAttemptAt, table.leaseExpiresAt, table.requestedAt
  ),
  index("privacy_job_owner_idx").on(table.firebaseUid, table.requestedAt),
  uniqueIndex("privacy_one_active_deletion_idx")
    .on(table.firebaseUid)
    .where(sql`${table.kind} = 'deletion' AND ${table.status} IN ('queued', 'running', 'retry')`),
]);

export const privacyArchiveEntries = sqliteTable("privacy_archive_entries", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => privacyJobs.id),
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  kind: text("kind").notNull(),
  logicalName: text("logical_name").notNull(),
  sourceRef: text("source_ref"),
  r2Key: text("r2_key").notNull(),
  sha256: text("sha256").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  rowCount: integer("row_count"),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
}, (table) => [
  uniqueIndex("privacy_archive_entry_name_unique_idx").on(table.jobId, table.logicalName),
  index("privacy_archive_entry_owner_idx").on(table.firebaseUid, table.jobId),
]);

// Relational ownership ledger for records stored in external vector indexes.
export const vectorIndexRecords = sqliteTable("vector_index_records", {
  id: text("id").primaryKey(),
  firebaseUid: text("firebase_uid").notNull().references(() => users.firebaseUid),
  vectorId: text("vector_id").notNull().unique(),
  namespace: text("namespace").notNull(),
  sourceTable: text("source_table").notNull(),
  sourceId: text("source_id").notNull(),
  createdAt: integer("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("vector_index_record_owner_idx").on(table.firebaseUid, table.namespace),
  uniqueIndex("vector_index_record_source_unique_idx").on(
    table.firebaseUid, table.namespace, table.sourceTable, table.sourceId
  ),
]);

// Type exports for application use.
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type HealthObservation = typeof healthObservations.$inferSelect;
export type NewHealthObservation = typeof healthObservations.$inferInsert;
export type GoogleHealthOauthAttempt = typeof googleHealthOauthAttempts.$inferSelect;
export type GoogleHealthConnection = typeof googleHealthConnections.$inferSelect;
export type Thread = typeof threads.$inferSelect;
export type NewThread = typeof threads.$inferInsert;
export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type Artifact = typeof artifacts.$inferSelect;
export type Memory = typeof memories.$inferSelect;
export type Plan = typeof plans.$inferSelect;
export type Workout = typeof workouts.$inferSelect;
export type Biomarker = typeof biomarkers.$inferSelect;
export type LabReport = typeof labReports.$inferSelect;
export type CheckIn = typeof checkIns.$inferSelect;
export type Schedule = typeof schedules.$inferSelect;
export type FileRow = typeof files.$inferSelect;
export type ToolCall = typeof toolCalls.$inferSelect;
export type RequestLog = typeof requestLog.$inferSelect;
export type PrivacyJob = typeof privacyJobs.$inferSelect;
export type NewPrivacyJob = typeof privacyJobs.$inferInsert;
export type PrivacyArchiveEntry = typeof privacyArchiveEntries.$inferSelect;
export type NewPrivacyArchiveEntry = typeof privacyArchiveEntries.$inferInsert;
export type VectorIndexRecord = typeof vectorIndexRecords.$inferSelect;
export type NewVectorIndexRecord = typeof vectorIndexRecords.$inferInsert;
export type FoodEntry = typeof foodEntries.$inferSelect;
export type NewFoodEntry = typeof foodEntries.$inferInsert;
export type Drink = typeof drinks.$inferSelect;
export type NewDrink = typeof drinks.$inferInsert;
export type ActivityStatus = typeof activityStatus.$inferSelect;
export type NewActivityStatus = typeof activityStatus.$inferInsert;
export type CycleEntry = typeof cycleEntries.$inferSelect;
export type NewCycleEntry = typeof cycleEntries.$inferInsert;
export type StrengthSession = typeof strengthSessions.$inferSelect;
export type NewStrengthSession = typeof strengthSessions.$inferInsert;
export type StrengthSet = typeof strengthSets.$inferSelect;
export type NewStrengthSet = typeof strengthSets.$inferInsert;
export type BioAgeSnapshot = typeof bioAgeSnapshots.$inferSelect;
export type NewBioAgeSnapshot = typeof bioAgeSnapshots.$inferInsert;
export type JournalTag = typeof journalTags.$inferSelect;
export type NewJournalTag = typeof journalTags.$inferInsert;

// Convenience export of all tables in one object so query code can do:
//   import * as schema from "./db/schema";
//   drizzle(env.DB, { schema });
export const tables = {
  users,
  healthObservations,
  healthCivilObservations,
  googleHealthOauthAttempts,
  googleHealthConnections,
  googleHealthWebhookInbox,
  googleHealthDeviceCaches,
  googleHealthSyncCheckpoints,
  googleHealthSyncSeen,
  googleHealthSyncQuarantine,
  threads,
  messages,
  artifacts,
  memories,
  plans,
  workouts,
  biomarkers,
  labReports,
  checkIns,
  schedules,
  files,
  toolCalls,
  requestLog,
  abuseRateLimits,
  foodEntries,
  drinks,
  activityStatus,
  cycleEntries,
  strengthSessions,
  strengthSets,
  bioAgeSnapshots,
  journalTags,
  weightEntries,
  privacyJobs,
  privacyArchiveEntries,
  vectorIndexRecords,
};

// Allowed message roles. Kept here so application code can reference them
// without re-declaring the union.
export const MESSAGE_ROLES = ["user", "assistant", "system", "tool"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];
