import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { encryptGoogleSecret } from "../src/oauth/google-health-crypto";
import { __setGoogleHealthFetchForTests } from "../src/oauth/google-health-client";
import { __setGoogleHealthDataTransportForTests, GOOGLE_HEALTH_SYNC_DATA_TYPES } from "../src/health/google-health-api";
import { runGoogleHealthSyncSweep, syncGoogleHealthDataType } from "../src/health/google-health-sync";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";

const db = (env as unknown as { DB: D1Database }).DB;
const key = "11".repeat(32);
const uid = "google-sync-user";
const now = Date.parse("2026-07-10T12:00:00Z");

beforeAll(async () => {
  await db.exec("CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text, created_at integer NOT NULL, profile_json text, profile_updated_at integer, civil_time_zone_id text);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_oauth_attempts (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, state_hash text NOT NULL UNIQUE, encrypted_code_verifier text NOT NULL, requested_scopes_json text NOT NULL, status text NOT NULL, created_at integer NOT NULL, expires_at integer NOT NULL, claimed_at integer, completed_at integer, error_code text);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_connections (firebase_uid text PRIMARY KEY NOT NULL, health_user_id text NOT NULL UNIQUE, encrypted_access_token text NOT NULL, encrypted_refresh_token text NOT NULL, access_token_expires_at integer NOT NULL, granted_scopes_json text NOT NULL, status text NOT NULL, token_version integer DEFAULT 1 NOT NULL, connected_at integer NOT NULL, updated_at integer NOT NULL, last_refresh_at integer, last_sync_at integer, error_code text, revocation_requested_at integer);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_device_caches (firebase_uid text PRIMARY KEY NOT NULL, devices_json text NOT NULL, fetched_at integer NOT NULL, expires_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, measurement_window_seconds integer, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, granularity text NOT NULL, physical_start_at integer NOT NULL, physical_end_at integer NOT NULL, provider_session_end_at integer, time_zone_start_id text, time_zone_end_id text, local_offset_start_minutes integer NOT NULL, local_offset_end_minutes integer NOT NULL, civil_date text NOT NULL, captured_at integer NOT NULL, synced_at integer, ingested_at integer NOT NULL, sample_count integer, expected_sample_count integer, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS health_observation_revision_unique ON health_observations (firebase_uid, provider, external_id, provider_field, revision);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_civil_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, civil_date text NOT NULL, synced_at integer NOT NULL, ingested_at integer NOT NULL, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS health_civil_observation_revision_unique ON health_civil_observations(firebase_uid,provider,external_id,provider_field,revision);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_sync_checkpoints (firebase_uid text NOT NULL, data_type text NOT NULL, high_watermark_at integer, scan_id text, window_start_at integer, window_end_at integer, page_token text, status text DEFAULT 'idle' NOT NULL, lease_owner text, lease_expires_at integer, consecutive_failures integer DEFAULT 0 NOT NULL, next_attempt_at integer, next_poll_at integer, last_success_at integer, last_error_code text, quarantined_count integer DEFAULT 0 NOT NULL, updated_at integer NOT NULL, PRIMARY KEY(firebase_uid,data_type));");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_sync_seen (firebase_uid text NOT NULL, data_type text NOT NULL, scan_id text NOT NULL, external_id text NOT NULL, provider_field text NOT NULL, PRIMARY KEY(firebase_uid,data_type,scan_id,external_id,provider_field));");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_sync_quarantine (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, data_type text NOT NULL, scan_id text NOT NULL, page_token text, point_name text, error_code text NOT NULL, payload_digest text NOT NULL, first_seen_at integer NOT NULL, last_seen_at integer NOT NULL, occurrence_count integer DEFAULT 1 NOT NULL, UNIQUE(firebase_uid,data_type,payload_digest));");
});

afterEach(async () => {
  __setGoogleHealthDataTransportForTests(null);
  __setGoogleHealthFetchForTests(null);
  __setTestVerifier(null);
  await db.prepare("DELETE FROM google_health_sync_quarantine WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM google_health_sync_seen WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM google_health_oauth_attempts WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM google_health_sync_checkpoints WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM health_observations WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM health_civil_observations WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM google_health_connections WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM google_health_device_caches WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM users WHERE firebase_uid = ?").bind(uid).run();
  await db.prepare("DELETE FROM google_health_sync_checkpoints WHERE firebase_uid LIKE 'perf-user-%'").run();
  await db.prepare("DELETE FROM google_health_connections WHERE firebase_uid LIKE 'perf-user-%'").run();
  await db.prepare("DELETE FROM users WHERE firebase_uid LIKE 'perf-user-%'").run();
});

async function connect() {
  await db.prepare("INSERT INTO users(firebase_uid,created_at) VALUES(?,?)").bind(uid, now).run();
  const access = await encryptGoogleSecret("valid-access", uid, "access_token", "connection", key);
  const refresh = await encryptGoogleSecret("refresh", uid, "refresh_token", "connection", key);
  await db.prepare("INSERT INTO google_health_connections(firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,granted_scopes_json,status,token_version,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    // Token validity is evaluated against the runtime clock, while sync window
    // assertions intentionally use the fixed fixture date above. Keep those
    // clocks independent so the test does not expire when the calendar moves.
    .bind(uid, "google-health-sync-id", access, refresh, Date.now() + 86_400_000, "[]", "connected", 1, now, now).run();
}

const source = {
  recordingMethod: "PASSIVELY_MEASURED",
  device: { formFactor: "FITNESS_BAND", manufacturer: "Google", displayName: "Fitbit tracker" },
  platform: "FITBIT",
};
function steps(start: string, count: string) {
  return { dataSource: source, steps: { interval: {
    startTime: start, startUtcOffset: "7200s",
    endTime: new Date(Date.parse(start) + 60_000).toISOString(), endUtcOffset: "7200s",
  }, count } };
}

function pointFor(dataType: string) {
  const sampleTime = { physicalTime: "2026-07-10T08:00:00Z", utcOffset: "7200s" };
  switch (dataType) {
  case "steps": return steps("2026-07-10T08:00:00Z", "10");
  case "heart-rate": return { dataSource: source, heartRate: { sampleTime, beatsPerMinute: "52" } };
  case "weight": return { dataSource: source, weight: { sampleTime, weightGrams: 72_000 } };
  case "body-fat": return { dataSource: source, bodyFat: { sampleTime, percentage: 18 } };
  case "sleep": return { dataSource: source, sleep: {
    interval: { startTime: "2026-07-09T22:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-10T06:00:00Z", endUtcOffset: "7200s" },
    stages: [{ startTime: "2026-07-09T22:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-09T22:30:00Z", endUtcOffset: "7200s", type: "DEEP" }],
    metadata: { externalId: "night-1" },
  } };
  case "daily-resting-heart-rate": return { dataSource: source, dailyRestingHeartRate: {
    date: { year: 2026, month: 7, day: 10 }, beatsPerMinute: "51",
    dailyRestingHeartRateMetadata: { calculationMethod: "WITH_SLEEP" },
  } };
  case "daily-heart-rate-variability": return { dataSource: source, dailyHeartRateVariability: {
    date: { year: 2026, month: 7, day: 10 }, averageHeartRateVariabilityMilliseconds: 42,
  } };
  case "heart-rate-variability": return { dataSource: source, heartRateVariability: { sampleTime, rootMeanSquareOfSuccessiveDifferencesMilliseconds: 42 } };
  case "oxygen-saturation": return { dataSource: source, oxygenSaturation: { sampleTime, percentage: 97 } };
  case "daily-oxygen-saturation": return { dataSource: source, dailyOxygenSaturation: { date: { year: 2026, month: 7, day: 10 }, averagePercentage: 96, lowerBoundPercentage: 94, upperBoundPercentage: 98 } };
  case "respiratory-rate-sleep-summary": return { dataSource: source, respiratoryRateSleepSummary: { sampleTime, fullSleepStats: { breathsPerMinute: 15 } } };
  case "daily-respiratory-rate": return { dataSource: source, dailyRespiratoryRate: { date: { year: 2026, month: 7, day: 10 }, breathsPerMinute: 15 } };
  case "daily-sleep-temperature-derivations": return { dataSource: source, dailySleepTemperatureDerivations: { date: { year: 2026, month: 7, day: 10 }, nightlyTemperatureCelsius: 33.2, baselineTemperatureCelsius: 33 } };
  case "run-vo2-max": return { dataSource: source, runVo2Max: { sampleTime, runVo2Max: 48 } };
  case "vo2-max": return { dataSource: source, vo2Max: { sampleTime, vo2Max: 48, measurementMethod: "FITBIT_RUN" } };
  case "daily-vo2-max": return { dataSource: source, dailyVo2Max: { date: { year: 2026, month: 7, day: 10 }, vo2Max: 48, estimated: true } };
  case "core-body-temperature": return { dataSource: source, coreBodyTemperature: { sampleTime, temperatureCelsius: 37, measurementLocation: "MOUTH" } };
  case "active-energy-burned": return { dataSource: source, activeEnergyBurned: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, kcal: 10 } };
  case "active-minutes": return { dataSource: source, activeMinutes: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, activeMinutesByActivityLevel: [{ activityLevel: "LIGHT", activeMinutes: "1" }] } };
  case "sedentary-period": return { dataSource: source, sedentaryPeriod: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval } };
  case "exercise": return { name: "users/u/dataTypes/exercise/dataPoints/workout-1", dataSource: source, exercise: {
    interval: { startTime: "2026-07-10T08:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-10T09:00:00Z", endUtcOffset: "7200s" },
    exerciseType: "RUNNING", displayName: "Run", activeDuration: "3000s", metricsSummary: {},
  } };
  case "distance": return { dataSource: source, distance: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, millimeters: "1000" } };
  case "altitude": return { dataSource: source, altitude: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, gainMillimeters: "1000" } };
  case "active-zone-minutes": return { dataSource: source, activeZoneMinutes: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, heartRateZone: "FAT_BURN", activeZoneMinutes: "1" } };
  case "time-in-heart-rate-zone": return { dataSource: source, timeInHeartRateZone: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, heartRateZoneType: "LIGHT" } };
  case "activity-level": return { dataSource: source, activityLevel: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, activityLevelType: "LIGHTLY_ACTIVE" } };
  case "swim-lengths-data": return { dataSource: source, swimLengthsData: { interval: steps("2026-07-10T08:00:00Z", "1").steps.interval, swimStrokeType: "FREESTYLE", strokeCount: "10" } };
  default: throw new Error(`unsupported fixture ${dataType}`);
  }
}

describe("Google Health fixed-window sync", () => {
  it("quarantines one malformed point without poisoning valid peers or inferring deletion", async () => {
    await connect();
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [
      steps("2026-07-10T08:00:00Z", "10"),
      { name: "bad-point", dataSource: source, steps: { interval: {}, count: "not-an-int" } },
    ] })) as typeof fetch, async () => undefined);
    const result = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 7, now });
    expect(result).toMatchObject({ status: "completed", accepted: 1, quarantined: 1, deleted: 0 });
    const quarantine = await db.prepare("SELECT point_name,error_code,occurrence_count FROM google_health_sync_quarantine WHERE firebase_uid=?")
      .bind(uid).first<any>();
    expect(quarantine).toMatchObject({ point_name: "bad-point", error_code: "invalid_steps", occurrence_count: 1 });
  });

  it("covers extreme sleep civil offsets but persists only authoritative physical-window sessions", async () => {
    await connect();
    const endAt = now - 5 * 60_000;
    const startAt = endAt - 7 * 86_400_000;
    const sleep = (end: number, offsetSeconds: number, id: string) => ({ name: id, dataSource: source, sleep: {
      interval: { startTime: new Date(end - 3_600_000).toISOString(), startUtcOffset: `${offsetSeconds}s`,
        endTime: new Date(end).toISOString(), endUtcOffset: `${offsetSeconds}s` },
      stages: [{ startTime: new Date(end - 3_600_000).toISOString(), startUtcOffset: `${offsetSeconds}s`,
        endTime: new Date(end).toISOString(), endUtcOffset: `${offsetSeconds}s`, type: "DEEP" }],
    } });
    let filter = "";
    __setGoogleHealthDataTransportForTests((async (input) => {
      filter = new URL(String(input)).searchParams.get("filter") ?? "";
      return Response.json({ dataPoints: [
        sleep(startAt + 60_000, 14 * 3_600, "utc-plus-14"),
        sleep(endAt - 60_000, -12 * 3_600, "utc-minus-12"),
        sleep(endAt + 60_000, 0, "outside"),
      ] });
    }) as typeof fetch, async () => undefined);
    const result = await syncGoogleHealthDataType(env as any, uid, "sleep", { maxPages: 1, backfillDays: 7, now });
    expect(result).toMatchObject({ status: "completed", accepted: 2 });
    expect(filter).toContain(new Date(startAt - 12 * 3_600_000).toISOString().slice(0, 19));
    expect(filter).toContain(new Date(endAt + 14 * 3_600_000).toISOString().slice(0, 19));
    const rows = await db.prepare("SELECT external_id FROM health_observations WHERE firebase_uid=? ORDER BY external_id").bind(uid).all<any>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results.every((row) => /^google-sleep-stage:[a-f0-9]{64}$/.test(row.external_id))).toBe(true);
  });

  it("admits exercise sessions by pinned physical end despite widened civil offset bounds", async () => {
    await connect();
    const endAt = now - 5 * 60_000, startAt = endAt - 7 * 86_400_000;
    const exercise = (end: number, offsetSeconds: number, id: string) => ({ name: id, dataSource: source, exercise: {
      interval: { startTime: new Date(end - 3_600_000).toISOString(), startUtcOffset: `${offsetSeconds}s`,
        endTime: new Date(end).toISOString(), endUtcOffset: `${offsetSeconds}s` },
      exerciseType: "FUTURE_SPORT", displayName: "Workout", activeDuration: "3000s", metricsSummary: {},
    } });
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [
      exercise(startAt, 14 * 3_600, "start-inclusive"),
      exercise(endAt - 1, -12 * 3_600, "end-minus-one"),
      exercise(startAt - 1, 14 * 3_600, "before-start"),
      exercise(endAt, -12 * 3_600, "end-exclusive"),
    ] })) as typeof fetch, async () => undefined);
    const result = await syncGoogleHealthDataType(env as any, uid, "exercise", { maxPages: 1, backfillDays: 7, now });
    expect(result).toMatchObject({ status: "completed", accepted: 2, quarantined: 0 });
    const rows = await db.prepare("SELECT external_id FROM health_observations WHERE firebase_uid=? AND metric='workout_duration' ORDER BY external_id").bind(uid).all<any>();
    expect(rows.results.map((row) => row.external_id)).toEqual(["end-minus-one", "start-inclusive"]);
  });

  it("tombstones an absent exercise crossing the targeted window start by authoritative session end", async () => {
    await connect();
    const endAt = now - 5 * 60_000, startAt = endAt - 7 * 86_400_000;
    const sessionEnd = startAt + 30 * 60_000;
    const crossing = { name: "crossing-exercise", dataSource: source, exercise: {
      interval: { startTime: new Date(startAt - 30 * 60_000).toISOString(), startUtcOffset: "50400s",
        endTime: new Date(sessionEnd).toISOString(), endUtcOffset: "50400s" },
      exerciseType: "RUNNING", displayName: "Crossing run", activeDuration: "3000s", metricsSummary: {},
    } };
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [crossing] })) as typeof fetch, async () => undefined);
    expect(await syncGoogleHealthDataType(env as any, uid, "exercise", { maxPages: 1, backfillDays: 7, now }))
      .toMatchObject({ status: "completed", accepted: 1, deleted: 0 });

    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [] })) as typeof fetch, async () => undefined);
    const reconciled = await syncGoogleHealthDataType(env as any, uid, "exercise", {
      maxPages: 1, backfillDays: 7, rescanDays: 7, now: now + 10 * 60_000,
    });
    expect(reconciled).toMatchObject({ status: "completed", accepted: 0, deleted: 1 });
    const rows = await db.prepare("SELECT external_id,revision,deleted,missing_reason,physical_start_at,physical_end_at FROM health_observations WHERE firebase_uid=? AND external_id='crossing-exercise' ORDER BY revision")
      .bind(uid).all<any>();
    expect(rows.results).toEqual([
      { external_id: "crossing-exercise", revision: 0, deleted: 0, missing_reason: null,
        physical_start_at: startAt - 30 * 60_000, physical_end_at: sessionEnd },
      { external_id: "crossing-exercise", revision: 1, deleted: 1, missing_reason: "deleted",
        physical_start_at: startAt - 30 * 60_000, physical_end_at: sessionEnd },
    ]);
  });

  it("tombstones an early stage removed from a crossing-window sleep session", async () => {
    await connect();
    const endAt = now - 5 * 60_000;
    const startAt = endAt - 7 * 86_400_000;
    const sessionEnd = startAt + 60 * 60_000;
    const early = { startTime: new Date(startAt - 60 * 60_000).toISOString(), startUtcOffset: "0s",
      endTime: new Date(startAt - 30 * 60_000).toISOString(), endUtcOffset: "0s", type: "LIGHT" };
    const late = { startTime: new Date(startAt + 30 * 60_000).toISOString(), startUtcOffset: "0s",
      endTime: new Date(sessionEnd).toISOString(), endUtcOffset: "0s", type: "DEEP" };
    const point = (stages: any[]) => ({ name: "crossing-session", dataSource: source, sleep: {
      interval: { startTime: early.startTime, startUtcOffset: "0s", endTime: new Date(sessionEnd).toISOString(), endUtcOffset: "0s" }, stages,
    } });
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [point([early, late])] })) as typeof fetch, async () => undefined);
    expect(await syncGoogleHealthDataType(env as any, uid, "sleep", { maxPages: 1, backfillDays: 7, now }))
      .toMatchObject({ status: "completed", accepted: 2 });
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [point([late])] })) as typeof fetch, async () => undefined);
    const rescanned = await syncGoogleHealthDataType(env as any, uid, "sleep", { maxPages: 1, backfillDays: 7, rescanDays: 7, now: now + 10 * 60_000 });
    expect(rescanned).toMatchObject({ status: "completed", duplicates: 1, deleted: 1 });
    const rows = await db.prepare("SELECT metric,revision,deleted,missing_reason FROM health_observations WHERE firebase_uid=? ORDER BY metric,revision")
      .bind(uid).all<any>();
    expect(rows.results).toEqual([
      { metric: "sleep_core", revision: 0, deleted: 0, missing_reason: null },
      { metric: "sleep_core", revision: 1, deleted: 1, missing_reason: "deleted" },
      { metric: "sleep_deep", revision: 0, deleted: 0, missing_reason: null },
    ]);
  });

  it("persists a page cursor, resumes the exact fixed query, and replays idempotently", async () => {
    await connect();
    const urls: URL[] = [];
    let call = 0;
    __setGoogleHealthDataTransportForTests((async (input, init) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer valid-access");
      urls.push(new URL(String(input)));
      call += 1;
      return call === 1
        ? Response.json({ dataPoints: [steps("2026-07-10T08:00:00Z", "10")], nextPageToken: "page-2" })
        : Response.json({ dataPoints: [steps("2026-07-10T08:01:00Z", "20")] });
    }) as typeof fetch, async () => undefined);

    const first = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 7, now });
    expect(first).toMatchObject({ status: "partial", pages: 1, accepted: 1 });
    const checkpoint = await db.prepare("SELECT page_token,window_start_at,window_end_at FROM google_health_sync_checkpoints WHERE firebase_uid=? AND data_type='steps'").bind(uid).first<any>();
    expect(checkpoint.page_token).toBe("page-2");

    const second = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 1, now: now + 1 });
    expect(second).toMatchObject({ status: "completed", pages: 1, accepted: 1, deleted: 0 });
    expect(urls[1].searchParams.get("pageToken")).toBe("page-2");
    expect(urls[1].searchParams.get("filter")).toBe(urls[0].searchParams.get("filter"));
    expect((await db.prepare("SELECT COUNT(*) AS count FROM health_observations WHERE firebase_uid=?").bind(uid).first<any>()).count).toBe(2);

    __setGoogleHealthDataTransportForTests((async () => Response.json({
      dataPoints: [steps("2026-07-10T08:00:00Z", "10"), steps("2026-07-10T08:01:00Z", "20")],
    })) as typeof fetch, async () => undefined);
    const replay = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 1, now: now + 10 * 60_000 });
    expect(replay).toMatchObject({ status: "completed", accepted: 0, duplicates: 2, deleted: 0 });
  });

  it("creates an immutable correction revision and tombstones absence only after the final page", async () => {
    await connect();
    __setGoogleHealthDataTransportForTests((async () => Response.json({
      dataPoints: [steps("2026-07-10T08:00:00Z", "10"), steps("2026-07-10T08:01:00Z", "20")],
    })) as typeof fetch, async () => undefined);
    await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 7, now });

    __setGoogleHealthDataTransportForTests((async () => Response.json({
      dataPoints: [steps("2026-07-10T08:00:00Z", "15")],
    })) as typeof fetch, async () => undefined);
    const corrected = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 1, now: now + 10 * 60_000 });
    expect(corrected).toMatchObject({ status: "completed", accepted: 1, deleted: 1 });
    const rows = await db.prepare("SELECT revision,value,deleted,missing_reason FROM health_observations WHERE firebase_uid=? ORDER BY physical_start_at,revision").bind(uid).all<any>();
    expect(rows.results).toEqual([
      { revision: 0, value: 10, deleted: 0, missing_reason: null },
      { revision: 1, value: 15, deleted: 0, missing_reason: null },
      { revision: 0, value: 20, deleted: 0, missing_reason: null },
      { revision: 1, value: null, deleted: 1, missing_reason: "deleted" },
    ]);
  });

  it("revises and tombstones civil physiological facts with provider metadata intact", async () => {
    await connect();
    const point = (averagePercentage: number, lower: number) => ({ name: "daily-spo2-2026-07-10", dataSource: source,
      dailyOxygenSaturation: { date: { year: 2026, month: 7, day: 10 }, averagePercentage,
        lowerBoundPercentage: lower, upperBoundPercentage: 99 } });
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [point(96, 93)] })) as typeof fetch, async () => undefined);
    expect(await syncGoogleHealthDataType(env as any, uid, "daily-oxygen-saturation", { maxPages: 1, backfillDays: 7, now }))
      .toMatchObject({ status: "completed", accepted: 1 });
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [point(97, 94)] })) as typeof fetch, async () => undefined);
    expect(await syncGoogleHealthDataType(env as any, uid, "daily-oxygen-saturation", { maxPages: 1, backfillDays: 7, rescanDays: 7, now: now + 10_000 }))
      .toMatchObject({ status: "completed", accepted: 1 });
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [] })) as typeof fetch, async () => undefined);
    expect(await syncGoogleHealthDataType(env as any, uid, "daily-oxygen-saturation", { maxPages: 1, backfillDays: 7, rescanDays: 7, now: now + 20_000 }))
      .toMatchObject({ status: "completed", deleted: 1 });
    const rows = await db.prepare("SELECT revision,value,deleted,provider_metadata_json AS metadata FROM health_civil_observations WHERE firebase_uid=? ORDER BY revision")
      .bind(uid).all<any>();
    expect(rows.results.map((row) => ({ revision: row.revision, value: row.value, deleted: row.deleted }))).toEqual([
      { revision: 0, value: 96, deleted: 0 }, { revision: 1, value: 97, deleted: 0 }, { revision: 2, value: null, deleted: 1 },
    ]);
    expect(JSON.parse(rows.results[1].metadata)).toMatchObject({ lowerConfidenceBoundPercentage: 94, upperConfidenceBoundPercentage: 99 });
    expect(JSON.parse(rows.results[2].metadata)).toMatchObject({ lowerConfidenceBoundPercentage: 94, upperConfidenceBoundPercentage: 99 });
  });

  it("honors Retry-After and never advances the checkpoint on terminal 429", async () => {
    await connect();
    const sleeps: number[] = [];
    __setGoogleHealthDataTransportForTests((async () => new Response(null, {
      status: 429, headers: { "Retry-After": "2" },
    })) as typeof fetch, async (milliseconds) => { sleeps.push(milliseconds); });
    const result = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 7, now });
    expect(result).toMatchObject({ status: "retry_wait", pages: 0, errorCode: "rate_limited" });
    expect(sleeps).toEqual([2_000, 2_000, 2_000]);
    const checkpoint = await db.prepare("SELECT page_token,status,next_attempt_at FROM google_health_sync_checkpoints WHERE firebase_uid=? AND data_type='steps'").bind(uid).first<any>();
    expect(checkpoint.page_token).toBeNull();
    expect(checkpoint.status).toBe("retry_wait");
    expect(checkpoint.next_attempt_at).toBe(now + 2_000);
  });

  it("uses injected full jitter for transient retries", async () => {
    await connect();
    const sleeps: number[] = [];
    __setGoogleHealthDataTransportForTests(
      (async () => new Response(null, { status: 503 })) as typeof fetch,
      async (milliseconds) => { sleeps.push(milliseconds); },
      () => 0.5
    );
    const result = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 42, now });
    expect(result).toMatchObject({ status: "retry_wait", pages: 0, errorCode: "transient" });
    expect(sleeps).toEqual([125, 250, 500]);
  });

  it("allows only one lease holder for a user and data type", async () => {
    await connect();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let release!: () => void;
    const mayFinish = new Promise<void>((resolve) => { release = resolve; });
    __setGoogleHealthDataTransportForTests((async () => {
      signalStarted();
      await mayFinish;
      return Response.json({ dataPoints: [] });
    }) as typeof fetch, async () => undefined);
    const first = syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 7, now });
    await started;
    const second = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 7, now });
    expect(second.status).toBe("busy");
    release();
    expect((await first).status).toBe("completed");
  });

  it("forces one token refresh after a premature API 401 and retries with the new token", async () => {
    await connect();
    __setGoogleHealthFetchForTests((async () => Response.json({
      access_token: "refreshed-access", expires_in: 3600, token_type: "Bearer",
    })) as typeof fetch);
    const authorization: string[] = [];
    __setGoogleHealthDataTransportForTests((async (_input, init) => {
      const header = (init?.headers as Record<string, string>).Authorization;
      authorization.push(header);
      return header === "Bearer valid-access"
        ? new Response(null, { status: 401 })
        : Response.json({ dataPoints: [] });
    }) as typeof fetch, async () => undefined);
    const result = await syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 7, now });
    expect(result.status).toBe("completed");
    expect(authorization).toEqual(["Bearer valid-access", "Bearer refreshed-access"]);
    expect((await db.prepare("SELECT token_version FROM google_health_connections WHERE firebase_uid=?").bind(uid).first<any>()).token_version).toBe(2);
  });

  it("fences an in-flight page before persistence when disconnect deletes imported data", async () => {
    await connect();
    let signalFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { signalFetchStarted = resolve; });
    let releaseFetch!: () => void;
    const fetchMayFinish = new Promise<void>((resolve) => { releaseFetch = resolve; });
    __setGoogleHealthDataTransportForTests((async () => {
      signalFetchStarted();
      await fetchMayFinish;
      return Response.json({ dataPoints: [steps("2026-07-10T08:00:00Z", "10")] });
    }) as typeof fetch, async () => undefined);
    __setGoogleHealthFetchForTests((async () => new Response(null, { status: 200 })) as typeof fetch);
    __setTestVerifier(async () => ({ uid }));

    const inFlight = syncGoogleHealthDataType(env as any, uid, "steps", { maxPages: 1, backfillDays: 42, now });
    await fetchStarted;
    const disconnected = await app.fetch(new Request(
      "https://bite.test/v1/integrations/google-health?deleteImportedData=true",
      { method: "DELETE", headers: { Authorization: "Bearer test" } }
    ), env as unknown as Record<string, unknown>);
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toMatchObject({
      status: "disconnected", deletedImportedData: true, googleRevocationConfirmed: true,
    });
    releaseFetch();
    expect(await inFlight).toMatchObject({ status: "blocked", errorCode: "sync_fence_lost" });
    expect((await db.prepare("SELECT COUNT(*) AS count FROM health_observations WHERE firebase_uid=? AND provider='google_health'").bind(uid).first<any>()).count).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS count FROM google_health_sync_seen WHERE firebase_uid=?").bind(uid).first<any>()).count).toBe(0);
  });

  it("gives every due data type one page before any type gets a second page", async () => {
    await connect();
    const calls: string[] = [];
    __setGoogleHealthDataTransportForTests((async (input) => {
      const match = /dataTypes\/([^/]+)\/dataPoints/.exec(new URL(String(input)).pathname)!;
      const dataType = match[1];
      calls.push(dataType);
      return Response.json({ dataPoints: [pointFor(dataType)], nextPageToken: `${dataType}-next` });
    }) as typeof fetch, async () => undefined);

    const first = await runGoogleHealthSyncSweep(env as any, { now, maxJobs: 2 });
    const second = await runGoogleHealthSyncSweep(env as any, { now: now + 2, maxJobs: 2 });
    const results = [...first, ...second];
    expect(results).toHaveLength(4);
    expect(results.every((result) => result.status === "partial" && result.pages === 1)).toBe(true);
    expect(new Set(calls).size).toBe(4);
  });

  it("gives distinct users the first scheduler turn and bounds concurrent jobs", async () => {
    for (const suffix of ["a", "b", "c"]) {
      const user = `perf-user-${suffix}`;
      await db.prepare("INSERT INTO users(firebase_uid,created_at) VALUES(?,?)").bind(user, now).run();
      const access = await encryptGoogleSecret("access", user, "access_token", "connection", key);
      const refresh = await encryptGoogleSecret("refresh", user, "refresh_token", "connection", key);
      await db.prepare(`INSERT INTO google_health_connections
        (firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,
         granted_scopes_json,status,token_version,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .bind(user, `health-${suffix}`, access, refresh, Date.now() + 86_400_000, "[]", "connected", 1, now, now).run();
    }
    let active = 0; let peak = 0;
    __setGoogleHealthDataTransportForTests((async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return Response.json({ dataPoints: [] });
    }) as typeof fetch, async () => undefined);
    const results = await runGoogleHealthSyncSweep(env as any, { now, maxJobs: 3, concurrency: 2 });
    expect(results).toHaveLength(3);
    expect(peak).toBe(2);
    const users = await db.prepare(`SELECT firebase_uid AS uid,COUNT(*) AS count FROM google_health_sync_checkpoints
      WHERE firebase_uid LIKE 'perf-user-%' AND last_success_at IS NOT NULL GROUP BY firebase_uid`).all<any>();
    expect(users.results.map((row: any) => row.uid).sort()).toEqual(["perf-user-a", "perf-user-b", "perf-user-c"]);
  });

  it("rotates fairly across more users than the sweep limit without starvation", async () => {
    const expected = ["perf-user-a", "perf-user-b", "perf-user-c", "perf-user-d", "perf-user-e"];
    for (const suffix of ["a", "b", "c", "d", "e"]) {
      const user = `perf-user-${suffix}`;
      await db.prepare("INSERT INTO users(firebase_uid,created_at) VALUES(?,?)").bind(user, now).run();
      const access = await encryptGoogleSecret("access", user, "access_token", "connection", key);
      const refresh = await encryptGoogleSecret("refresh", user, "refresh_token", "connection", key);
      await db.prepare(`INSERT INTO google_health_connections
        (firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,
         granted_scopes_json,status,token_version,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .bind(user, `rotation-${suffix}`, access, refresh, Date.now() + 86_400_000, "[]", "connected", 1, now, now).run();
    }
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [] })) as typeof fetch, async () => undefined);
    const servedBySweep: string[][] = [];
    for (let sweep = 1; sweep <= 3; sweep++) {
      await runGoogleHealthSyncSweep(env as any, { now: now + sweep, maxJobs: 2, concurrency: 1 });
      const served = await db.prepare(`SELECT firebase_uid AS uid FROM google_health_connections
        WHERE firebase_uid LIKE 'perf-user-%' AND updated_at=? ORDER BY firebase_uid`)
        .bind(now + sweep).all<{ uid: string }>();
      servedBySweep.push(served.results.map((row) => row.uid));
    }
    expect(servedBySweep).toEqual([
      ["perf-user-a", "perf-user-b"],
      ["perf-user-c", "perf-user-d"],
      ["perf-user-a", "perf-user-e"],
    ]);
    expect(new Set(servedBySweep.flat())).toEqual(new Set(expected));
  });

  it("filters webhook repair checkpoints before the polling LIMIT", async () => {
    await connect();
    await db.prepare(`INSERT INTO google_health_sync_checkpoints
      (firebase_uid,data_type,status,consecutive_failures,next_poll_at,updated_at)
      VALUES(?,?,?,?,?,?)`).bind(uid, "steps", "idle", 0, now, now).run();
    for (let index = 0; index < 32; index++) await db.prepare(`INSERT INTO google_health_sync_checkpoints
      (firebase_uid,data_type,status,consecutive_failures,next_poll_at,updated_at)
      VALUES(?,?,?,?,?,?)`).bind(uid, `webhook:limit-${index}`, "idle", 0, 0, 0).run();
    const calls: string[] = [];
    __setGoogleHealthDataTransportForTests((async (input) => {
      calls.push(String(input)); return Response.json({ dataPoints: [] });
    }) as typeof fetch, async () => undefined);
    const results = await runGoogleHealthSyncSweep(env as any, { now, maxJobs: 1 });
    expect(results).toHaveLength(1);
    expect(calls[0]).toContain("/dataTypes/");
    expect(calls[0]).not.toContain("webhook");
  });

  it("seeds every official polling type even when repair rows exceed the official count", async () => {
    await connect();
    for (let index = 0; index < GOOGLE_HEALTH_SYNC_DATA_TYPES.length + 5; index++) await db.prepare(`INSERT INTO google_health_sync_checkpoints
      (firebase_uid,data_type,status,consecutive_failures,next_poll_at,updated_at)
      VALUES(?,?,?,?,?,?)`).bind(uid, `webhook:seed-${index}`, "idle", 0, now + 60_000, now).run();
    __setGoogleHealthDataTransportForTests((async () => Response.json({ dataPoints: [] })) as typeof fetch, async () => undefined);
    await runGoogleHealthSyncSweep(env as any, { now, maxJobs: 1 });
    const official = await db.prepare(`SELECT COUNT(*) AS count FROM google_health_sync_checkpoints
      WHERE firebase_uid=? AND data_type NOT LIKE 'webhook:%'`).bind(uid).first<{ count: number }>();
    expect(official?.count).toBe(GOOGLE_HEALTH_SYNC_DATA_TYPES.length);
  });

  it("reconciles a historical webhook window without changing polling watermark or an initial paginated scan", async () => {
    await connect();
    const pollScan = "poll-initial-scan";
    await db.prepare(`INSERT INTO google_health_sync_checkpoints
      (firebase_uid,data_type,high_watermark_at,scan_id,window_start_at,window_end_at,page_token,status,
       lease_owner,lease_expires_at,consecutive_failures,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(uid, "steps", now, pollScan, now - 86_400_000, now,
        "poll-next-page", "running", "expired-poller", now - 1, 0, now - 1).run();
    const historicalStart = Date.parse("2026-01-02T08:00:00Z");
    const historicalEnd = Date.parse("2026-01-02T09:00:00Z");
    let requested = "";
    __setGoogleHealthDataTransportForTests((async (input) => {
      requested = String(input);
      return Response.json({ dataPoints: [steps("2026-01-02T08:10:00Z", "20")] });
    }) as typeof fetch, async () => undefined);
    const result = await syncGoogleHealthDataType(env as any, uid, "steps", {
      maxPages: 10, backfillDays: 42, now,
      targetedWindow: { startAt: historicalStart, endAt: historicalEnd, checkpointKey: "webhook:repair-old" },
    });
    expect(result).toMatchObject({ status: "completed", accepted: 1 });
    expect(decodeURIComponent(requested)).toContain("2026-01-02T08:00:00.000Z");
    const polling = await db.prepare("SELECT * FROM google_health_sync_checkpoints WHERE firebase_uid=? AND data_type='steps'").bind(uid).first<any>();
    expect(polling).toMatchObject({ high_watermark_at: now, scan_id: pollScan, page_token: "poll-next-page", lease_owner: "expired-poller" });
    expect(await db.prepare("SELECT 1 FROM google_health_sync_checkpoints WHERE firebase_uid=? AND data_type='webhook:repair-old'").bind(uid).first()).toBeNull();
  });

  it("resumes a targeted repair from its own expired mid-pagination lease", async () => {
    await connect();
    const start = Date.parse("2026-03-01T00:00:00Z"); const end = start + 3_600_000;
    await db.prepare(`INSERT INTO google_health_sync_checkpoints
      (firebase_uid,data_type,scan_id,window_start_at,window_end_at,page_token,status,lease_owner,
       lease_expires_at,consecutive_failures,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(uid, "webhook:resume", "repair-scan", start, end,
        "repair-page-2", "running", "dead-worker", now - 1, 0, now - 1).run();
    let pageToken: string | null = null;
    __setGoogleHealthDataTransportForTests((async (input) => {
      pageToken = new URL(String(input)).searchParams.get("pageToken");
      return Response.json({ dataPoints: [] });
    }) as typeof fetch, async () => undefined);
    const result = await syncGoogleHealthDataType(env as any, uid, "steps", {
      maxPages: 10, backfillDays: 42, now,
      targetedWindow: { startAt: start, endAt: end, checkpointKey: "webhook:resume" },
    });
    expect(result.status).toBe("completed");
    expect(pageToken).toBe("repair-page-2");
    // Membership was already cleared before a simulated crash at the
    // completion boundary; replay remains safe and reconstructs final state.
    expect(await db.prepare("SELECT 1 FROM google_health_sync_seen WHERE firebase_uid=? AND scan_id='repair-scan'").bind(uid).first()).toBeNull();
    expect(await db.prepare("SELECT 1 FROM google_health_sync_checkpoints WHERE firebase_uid=? AND data_type='webhook:resume'").bind(uid).first()).toBeNull();
  });

  it("does not poll a completed checkpoint again before its scheduled interval", async () => {
    await connect();
    let calls = 0;
    __setGoogleHealthDataTransportForTests((async (input) => {
      calls += 1;
      const dataType = /dataTypes\/([^/]+)\/dataPoints/.exec(new URL(String(input)).pathname)![1];
      return Response.json({ dataPoints: [pointFor(dataType)] });
    }) as typeof fetch, async () => undefined);
    const first = await runGoogleHealthSyncSweep(env as any, { now, maxJobs: GOOGLE_HEALTH_SYNC_DATA_TYPES.length });
    expect(first.every((result) => result.status === "completed")).toBe(true);
    expect(calls).toBe(GOOGLE_HEALTH_SYNC_DATA_TYPES.length);
    const second = await runGoogleHealthSyncSweep(env as any, { now: now + 1, maxJobs: GOOGLE_HEALTH_SYNC_DATA_TYPES.length });
    expect(second).toEqual([]);
    expect(calls).toBe(GOOGLE_HEALTH_SYNC_DATA_TYPES.length);
  });
});
