import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";

const uid = "observation-route-test";
const otherUID = "observation-route-other-user";
const observation = {
  provider: "apple_health",
  sourceFamily: "apple_health",
  sourceOriginId: "apple-watch-device-1",
  sourceApp: "Apple Health",
  deviceModel: "Apple Watch",
  recordingMethod: "passive",
  providerField: "steps",
  measurementProtocol: "provider_daily_total",
  measurementWindowSeconds: null,
  physiologicalContext: "daily",
  providerAlgorithmVersion: null,
  externalId: "google-steps-2026-07-09",
  revision: 0,
  metric: "steps",
  statistic: "sum",
  value: 0,
  unit: "count",
  granularity: "daily_aggregate",
  physicalStartAt: Date.parse("2026-07-08T22:00:00Z"),
  physicalEndAt: Date.parse("2026-07-09T22:00:00Z"),
  timeZoneStartId: "Europe/Rome",
  timeZoneEndId: "Europe/Rome",
  localOffsetStartMinutes: 120,
  localOffsetEndMinutes: 120,
  civilDate: "2026-07-09",
  capturedAt: Date.parse("2026-07-09T22:00:00Z"),
  syncedAt: Date.parse("2026-07-09T22:05:00Z"),
  sampleCount: 1,
  expectedSampleCount: 1,
  missingReason: null,
  deleted: false,
  qualityFlags: [],
};

beforeAll(async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.exec("CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text, created_at integer NOT NULL, profile_json text, profile_updated_at integer, civil_time_zone_id text);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, measurement_window_seconds integer, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, granularity text NOT NULL, physical_start_at integer NOT NULL, physical_end_at integer NOT NULL, provider_session_end_at integer, time_zone_start_id text, time_zone_end_id text, local_offset_start_minutes integer NOT NULL, local_offset_end_minutes integer NOT NULL, civil_date text NOT NULL, captured_at integer NOT NULL, synced_at integer, ingested_at integer NOT NULL, sample_count integer, expected_sample_count integer, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS health_observation_revision_unique ON health_observations (firebase_uid, provider, external_id, provider_field, revision);");
});

afterEach(async () => {
  __setTestVerifier(null);
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.prepare("DELETE FROM health_observations WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM health_observations WHERE firebase_uid = ?").bind(otherUID).run();
  await db.prepare("DELETE FROM users WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM users WHERE firebase_uid = ?").bind(otherUID).run();
});

describe("POST /v1/health-observations", () => {
  it("rejects an oversized body before JSON parsing", async () => {
    __setTestVerifier(async () => ({ uid }));
    const response = await app.fetch(new Request("https://bite.test/v1/health-observations", {
      method: "POST",
      headers: {
        Authorization: "Bearer test",
        "Content-Type": "application/json",
        "Content-Length": String(1024 * 1024 + 1),
      },
      body: JSON.stringify({ observations: [observation] }),
    }), env as unknown as Record<string, unknown>);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "request_body_too_large" });
  });

  it("is idempotent and rejects same-revision payload conflicts", async () => {
    __setTestVerifier(async () => ({ uid }));
    const send = (item: unknown) => app.fetch(new Request("https://bite.test/v1/health-observations", {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
      body: JSON.stringify({ observations: [item] }),
    }), env as unknown as Record<string, unknown>);

    const first = await send(observation);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ accepted: 1, duplicates: 0, conflicts: 0, invalid: 0 });

    const duplicate = await send(observation);
    expect(await duplicate.json()).toMatchObject({ accepted: 0, duplicates: 1, conflicts: 0 });

    const conflict = await send({ ...observation, value: 12 });
    expect(await conflict.json()).toMatchObject({ accepted: 0, duplicates: 0, conflicts: 1 });
  });

  it("accepts a deletion as a new immutable revision and reports invalid rows", async () => {
    __setTestVerifier(async () => ({ uid }));
    const response = await app.fetch(new Request("https://bite.test/v1/health-observations", {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
      body: JSON.stringify({ observations: [
        observation,
        { ...observation, revision: 1, value: null, missingReason: "deleted", deleted: true },
        { ...observation, externalId: "bad", unit: "bpm" },
      ] }),
    }), env as unknown as Record<string, unknown>);
    expect(await response.json()).toMatchObject({ accepted: 2, invalid: 1, conflicts: 0 });
  });

  it("rejects client-supplied Google facts because that provider is server-managed", async () => {
    __setTestVerifier(async () => ({ uid }));
    const sampleStart = Date.parse("2026-07-09T10:00:00Z");
    const shared = {
      ...observation, provider: "google_health", sourceFamily: "google_wearables",
      externalId: "users/u/dataTypes/heart-rate-variability/dataPoints/abc",
      statistic: "sample", granularity: "sample",
      physicalStartAt: sampleStart, physicalEndAt: sampleStart,
      localOffsetStartMinutes: 120, localOffsetEndMinutes: 120,
      civilDate: "2026-07-09", measurementWindowSeconds: null,
      physiologicalContext: "rest", value: 42, unit: "ms",
    };
    const response = await app.fetch(new Request("https://bite.test/v1/health-observations", {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
      body: JSON.stringify({ observations: [
        {
          ...shared, metric: "hrv_rmssd",
          providerField: "heartRateVariability.rootMeanSquareOfSuccessiveDifferencesMilliseconds",
          measurementProtocol: "google_intraday_rmssd",
        },
        {
          ...shared, metric: "hrv_sdnn",
          providerField: "heartRateVariability.standardDeviationMilliseconds",
          measurementProtocol: "google_intraday_sdnn",
        },
      ] }),
    }), env as unknown as Record<string, unknown>);
    expect(await response.json()).toMatchObject({ accepted: 0, conflicts: 0, invalid: 2 });
  });

  it("exports only the authenticated user's observations with stable bounded pagination", async () => {
    const ingestAs = (authenticatedUID: string, observations: unknown[]) => {
      __setTestVerifier(async () => ({ uid: authenticatedUID }));
      return app.fetch(new Request("https://bite.test/v1/health-observations", {
        method: "POST",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: JSON.stringify({ observations }),
      }), env as unknown as Record<string, unknown>);
    };
    const otherIngest = await ingestAs(otherUID, [{ ...observation, externalId: "other-user-steps" }]);
    expect(await otherIngest.json()).toMatchObject({ accepted: 1 });
    const ingest = await ingestAs(uid, [
      observation,
      { ...observation, externalId: "apple-steps-second" },
    ]);
    expect(await ingest.json()).toMatchObject({ accepted: 2 });
    __setTestVerifier(async () => ({ uid }));

    const first = await app.fetch(new Request("https://bite.test/v1/health-observations/export?limit=1", {
      headers: { Authorization: "Bearer test" },
    }), env as unknown as Record<string, unknown>);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const firstBody = await first.json() as any;
    expect(firstBody.observations).toHaveLength(1);
    expect(firstBody.nextCursor).not.toBeNull();
    expect(firstBody.observations[0].qualityFlags).toEqual([]);
    expect(firstBody.observations[0].qualityFlagsJSON).toBeUndefined();
    expect(firstBody.observations[0].externalId).not.toBe("other-user-steps");

    const next = new URL("https://bite.test/v1/health-observations/export");
    next.searchParams.set("limit", "1");
    next.searchParams.set("afterIngestedAt", String(firstBody.nextCursor.afterIngestedAt));
    next.searchParams.set("afterId", firstBody.nextCursor.afterId);
    const second = await app.fetch(new Request(next, { headers: { Authorization: "Bearer test" } }), env as unknown as Record<string, unknown>);
    const secondBody = await second.json() as any;
    expect(secondBody.observations).toHaveLength(1);
    expect(secondBody.observations[0].id).not.toBe(firstBody.observations[0].id);
    expect(secondBody.observations[0].externalId).not.toBe("other-user-steps");
    expect(secondBody.nextCursor).toBeNull();

    const malformed = await app.fetch(new Request("https://bite.test/v1/health-observations/export?afterIngestedAt=1", {
      headers: { Authorization: "Bearer test" },
    }), env as unknown as Record<string, unknown>);
    expect(malformed.status).toBe(400);
  });
});
