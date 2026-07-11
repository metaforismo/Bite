import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";
import { buildHealthTrendEligibility, type DailyHealthFact } from "../src/health/trend-eligibility";

const uid = "health-trend-test-user";
const db = (env as unknown as { DB: D1Database }).DB;

beforeAll(async () => {
  await db.exec("CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text, created_at integer NOT NULL, profile_json text, profile_updated_at integer, civil_time_zone_id text);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, measurement_window_seconds integer, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, granularity text NOT NULL, physical_start_at integer NOT NULL, physical_end_at integer NOT NULL, time_zone_start_id text, time_zone_end_id text, local_offset_start_minutes integer NOT NULL, local_offset_end_minutes integer NOT NULL, civil_date text NOT NULL, captured_at integer NOT NULL, synced_at integer, ingested_at integer NOT NULL, sample_count integer, expected_sample_count integer, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS health_observation_revision_unique ON health_observations (firebase_uid, provider, external_id, provider_field, revision);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_civil_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, civil_date text NOT NULL, synced_at integer NOT NULL, ingested_at integer NOT NULL, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
});

afterEach(async () => {
  __setTestVerifier(null);
  await db.prepare("DELETE FROM health_observations WHERE firebase_uid=?").bind(uid).run();
  await db.prepare("DELETE FROM health_civil_observations WHERE firebase_uid=?").bind(uid).run();
  await db.prepare("DELETE FROM users WHERE firebase_uid=?").bind(uid).run();
});

function fact(overrides: Partial<DailyHealthFact> = {}): DailyHealthFact {
  return {
    metric: "steps", measurementProtocol: "raw_steps", physiologicalContext: "mixed",
    statistic: "sum", unit: "count", civilDate: "2026-06-01", value: 1_000,
    provider: "google_health", sourceOriginId: "fitbit", latestCapturedAt: Date.parse("2026-07-09T12:00:00Z"),
    deviceModel: "Fitbit", providerAlgorithmVersion: "v1",
    sampleCount: 1, missingCount: 0, qualityFlagCount: 0,
    unresolved: false, unresolvedReason: null, ...overrides,
  };
}

describe("health trend data-quality eligibility", () => {
  it("keeps weighted zone credit, elapsed zone time, and activity classification in separate series", async () => {
    const shared = { civilDate: "2026-07-01", latestCapturedAt: Date.parse("2026-07-01T12:00:00Z") };
    const result = await buildHealthTrendEligibility([
      fact({ ...shared, metric: "active_zone_minutes", measurementProtocol: "google_active_zone_minutes_cardio", statistic: "sum", unit: "min", value: 20 }),
      fact({ ...shared, metric: "time_in_heart_rate_zone", measurementProtocol: "google_time_in_hr_zone_cardio", statistic: "duration", unit: "min", value: 10 }),
      fact({ ...shared, metric: "activity_level_duration", measurementProtocol: "google_activity_level_very_active", statistic: "duration", unit: "min", value: 10 }),
    ], Date.parse("2026-07-02T00:00:00Z"));
    const activity = result.domains.find((domain) => domain.domain === "activity")!;
    expect(activity.series.map((series) => series.metric).sort()).toEqual(["active_zone_minutes", "activity_level_duration", "time_in_heart_rate_zone"]);
    expect(activity.series.map((series) => series.latestValue).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([10, 10, 20]);
    expect(activity.sourceSelectionRequired).toBe(false);
  });
  it("preserves a true zero and reports early calibration without inventing a score", async () => {
    const now = Date.parse("2026-07-01T00:00:00Z");
    const start = now - 42 * 86_400_000;
    const facts = Array.from({ length: 42 }, (_, index) => fact({
      civilDate: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      value: index === 41 ? 0 : 1_000 + index,
      latestCapturedAt: start + index * 86_400_000,
    }));
    const result = await buildHealthTrendEligibility(facts, now);
    const activity = result.domains.find((domain) => domain.domain === "activity")!;
    expect(activity.state).toBe("early");
    expect(activity.series[0].windows.early).toMatchObject({
      baseline: { validDays: 28, requiredDays: 28 },
      current: { validDays: 14, requiredDays: 10 },
    });
    expect(activity.series[0].trend?.currentMedian).toBeGreaterThanOrEqual(0);
    expect(activity.series[0].latestValue).toBe(0);
    expect(activity.dataQualityScore).toBeGreaterThan(0);
    expect(activity.dataQualityMeaning).toBe("data_quality_score_not_clinical_confidence");
    expect(result.healthspanTrend).toMatchObject({ kind: "domain_only", compositeScore: null, biologicalAge: null, paceOfAging: null });
    expect(result.inputDigest).toMatch(/^[a-f0-9]{64}$/);
    const reordered = await buildHealthTrendEligibility([...facts].reverse(), now);
    expect(reordered.inputDigest).toBe(result.inputDigest);
    expect(reordered.domains.find((domain) => domain.domain === "activity")!.series[0].evidence.inputDigest)
      .toBe(activity.series[0].evidence.inputDigest);
  });

  it("excludes unresolved source conflicts and counts explicit missing separately", async () => {
    const result = await buildHealthTrendEligibility([
      fact({ civilDate: "2026-07-01", value: null, unresolved: true, unresolvedReason: "source_conflict" }),
      fact({ civilDate: "2026-07-02", value: null, missingCount: 1 }),
      fact({ civilDate: "2026-07-03", value: 0 }),
    ], Date.parse("2026-07-04T00:00:00Z"));
    const series = result.domains.find((domain) => domain.domain === "activity")!.series[0];
    expect(series.daysWithData).toBe(1);
    expect(series.daysMissing).toBe(1);
    expect(series.unresolvedDays).toEqual(["2026-07-01"]);
    expect(series.latestValue).toBe(0);
  });

  it("requires strict source/device series and suppresses stale trends after 72 hours", async () => {
    const now = Date.parse("2026-07-01T00:00:00Z");
    const start = now - 42 * 86_400_000;
    const splitDevices = Array.from({ length: 42 }, (_, index) => fact({
      civilDate: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      deviceModel: index % 2 === 0 ? "device-a" : "device-b",
      latestCapturedAt: now - 4 * 86_400_000,
    }));
    const split = await buildHealthTrendEligibility(splitDevices, now);
    const activity = split.domains.find((domain) => domain.domain === "activity")!;
    expect(activity.state).toBe("insufficient");
    expect(activity.series).toHaveLength(2);

    const staleSingleSource = splitDevices.map((item) => ({ ...item, deviceModel: "device-a" }));
    const stale = await buildHealthTrendEligibility(staleSingleSource, now);
    const staleActivity = stale.domains.find((domain) => domain.domain === "activity")!;
    expect(staleActivity.state).toBe("early");
    expect(staleActivity.staleSuppressed).toBe(true);
    expect(staleActivity.trend).toBeNull();
  });

  it("establishes only after two adjacent 28-day windows each have 20 valid days", async () => {
    const now = Date.parse("2026-07-01T00:00:00Z");
    const start = now - 56 * 86_400_000;
    const facts = Array.from({ length: 56 }, (_, index) => fact({
      civilDate: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      value: 1_000 + index * 10,
      latestCapturedAt: start + index * 86_400_000,
    }));
    const result = await buildHealthTrendEligibility(facts, now);
    const activity = result.domains.find((domain) => domain.domain === "activity")!;
    expect(activity.state).toBe("established");
    expect(activity.series[0].windows.established).toMatchObject({
      prior: { validDays: 28, requiredDays: 20 },
      current: { validDays: 28, requiredDays: 20 },
    });
    expect(activity.trend?.medianChange).toBe(280);
    expect(activity.trend?.comparisonTransform).toBe("log1p");
    expect(activity.trend?.standardizedChange).not.toBeNull();
  });

  it("falls back to IQR when baseline MAD is zero but dispersion still exists", async () => {
    const now = Date.parse("2026-07-01T00:00:00Z");
    const start = now - 42 * 86_400_000;
    const facts = Array.from({ length: 42 }, (_, index) => fact({
      civilDate: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      value: index < 20 ? 0 : index < 28 ? 1 : 2,
      latestCapturedAt: start + index * 86_400_000,
    }));
    const result = await buildHealthTrendEligibility(facts, now);
    const trend = result.domains.find((domain) => domain.domain === "activity")!.trend;
    expect(trend?.baselineMedian).toBe(0);
    expect(trend?.robustScale).not.toBeNull();
    expect(trend?.standardizedChange).not.toBeNull();
  });

  it("selects latest revisions in SQL and fails closed across source lineages", async () => {
    __setTestVerifier(async () => ({ uid }));
    const now = Date.now();
    await db.prepare("INSERT INTO users(firebase_uid,created_at,civil_time_zone_id) VALUES(?,?,?)").bind(uid, now, "Europe/Rome").run();
    const day = 86_400_000;
    await insertObservation({ id: "zero", externalId: "zero", provider: "google_health", origin: "fitbit", start: now - 4 * day, value: 0 });
    await insertObservation({ id: "missing", externalId: "missing", provider: "google_health", origin: "fitbit", start: now - 3 * day, value: null, missingReason: "not_synced" });
    await insertObservation({ id: "old", externalId: "deleted", provider: "google_health", origin: "fitbit", start: now - 2 * day, value: 10 });
    await insertObservation({ id: "tombstone", externalId: "deleted", provider: "google_health", origin: "fitbit", start: now - 2 * day, value: null, missingReason: "deleted", deleted: true, revision: 1 });
    await insertObservation({ id: "google-conflict", externalId: "google-conflict", provider: "google_health", origin: "fitbit", start: now - day, value: 20 });
    await insertObservation({ id: "apple-conflict", externalId: "apple-conflict", provider: "apple_health", origin: "watch", start: now - day, value: 21 });

    const response = await app.fetch(new Request("https://bite.test/v1/health-trends/eligibility", {
      headers: { Authorization: "Bearer test" },
    }), env as unknown as Record<string, unknown>);
    expect(response.status).toBe(200);
    const body = await response.json() as Awaited<ReturnType<typeof buildHealthTrendEligibility>>;
    const activity = body.domains.find((domain) => domain.domain === "activity")!;
    const series = activity.series.find((item) => item.sourceOriginId === "fitbit")!;
    expect(series).toMatchObject({ daysWithData: 1, daysMissing: 1, latestValue: 0 });
    expect(activity.exclusions.reasons).toContain("source_conflict");
    expect(activity.exclusions.unresolvedDays).toBe(1);
    expect(body.healthspanTrend.compositeScore).toBeNull();
  });

  it("ages civil-only facts from their measurement date rather than import time", async () => {
    __setTestVerifier(async () => ({ uid }));
    const now = Date.now();
    await db.prepare("INSERT INTO users(firebase_uid,created_at,civil_time_zone_id) VALUES(?,?,?)").bind(uid, now, "Europe/Rome").run();
    const oldDate = new Date(now - 10 * 86_400_000).toISOString().slice(0, 10);
    await db.prepare(`INSERT INTO health_civil_observations
      (id,firebase_uid,provider,source_family,source_origin_id,source_app,recording_method,provider_field,
       measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,civil_date,
       synced_at,ingested_at,deleted,quality_flags_json,payload_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      "civil-old", uid, "google_health", "google_wearables", "fitbit", "com.google.fitbit", "derived",
      "dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds", "google_daily_rmssd", "daily",
      "daily-old", 0, "hrv_rmssd", "average", 42, "ms", oldDate, now, now, 0, "[]", "digest"
    ).run();
    const response = await app.fetch(new Request("https://bite.test/v1/health-trends/eligibility", {
      headers: { Authorization: "Bearer test" },
    }), env as unknown as Record<string, unknown>);
    expect(response.status).toBe(200);
    const body = await response.json() as Awaited<ReturnType<typeof buildHealthTrendEligibility>>;
    const series = body.domains.find((domain) => domain.domain === "autonomic")!.series[0];
    expect(series.freshnessHours).toBeGreaterThan(9 * 24);
    expect(series.staleWarning).toBe(true);
  });
});

async function insertObservation(input: {
  id: string; externalId: string; provider: "google_health" | "apple_health"; origin: string;
  start: number; value: number | null; missingReason?: string | null; deleted?: boolean; revision?: number;
}) {
  const civilDate = new Date(input.start).toISOString().slice(0, 10);
  await db.prepare(`
    INSERT INTO health_observations (
      id,firebase_uid,provider,source_family,source_origin_id,source_app,recording_method,
      provider_field,measurement_protocol,physiological_context,external_id,revision,
      metric,statistic,value,unit,granularity,physical_start_at,physical_end_at,
      local_offset_start_minutes,local_offset_end_minutes,civil_date,captured_at,ingested_at,
      missing_reason,deleted,quality_flags_json,payload_digest
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    input.id, uid, input.provider, input.provider === "google_health" ? "google_wearables" : "apple_health",
    input.origin, input.provider, "passive", "steps.count", "raw_steps", "mixed",
    input.externalId, input.revision ?? 0, "steps", "sum", input.value, "count", "daily_aggregate",
    input.start, input.start + 86_400_000, 0, 0, civilDate, input.start + 86_400_000,
    input.start + 86_400_000, input.missingReason ?? null, input.deleted ? 1 : 0, "[]", input.id
  ).run();
}
