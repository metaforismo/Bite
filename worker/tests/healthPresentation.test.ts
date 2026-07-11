import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";
import { getHealthSnapshotTool } from "../src/tools/getHealthSnapshot";
import { civilDateAtTimeZone } from "../src/health/civil-time";

const db = (env as unknown as { DB: D1Database }).DB;
const uid = "presentation-route-user";
beforeAll(async () => {
  await db.exec("CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text, created_at integer NOT NULL, profile_json text, profile_updated_at integer, civil_time_zone_id text);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, measurement_window_seconds integer, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, granularity text NOT NULL, physical_start_at integer NOT NULL, physical_end_at integer NOT NULL, provider_session_end_at integer, time_zone_start_id text, time_zone_end_id text, local_offset_start_minutes integer NOT NULL, local_offset_end_minutes integer NOT NULL, civil_date text NOT NULL, captured_at integer NOT NULL, synced_at integer, ingested_at integer NOT NULL, sample_count integer, expected_sample_count integer, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_civil_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, civil_date text NOT NULL, synced_at integer NOT NULL, ingested_at integer NOT NULL, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
});
afterEach(async () => { __setTestVerifier(null); await db.prepare("DELETE FROM health_observations WHERE firebase_uid=?").bind(uid).run(); await db.prepare("DELETE FROM health_civil_observations WHERE firebase_uid=?").bind(uid).run(); await db.prepare("DELETE FROM users WHERE firebase_uid=?").bind(uid).run(); });

describe("unified health presentation", () => {
  it("fails closed on cross-provider disagreement and permits visible explicit preference", async () => {
    const now = Date.now();
    await db.prepare("INSERT INTO users(firebase_uid,created_at,civil_time_zone_id) VALUES(?,?,?)").bind(uid, now, "Europe/Rome").run();
    for (const [provider, value] of [["apple_health", 50], ["google_health", 80]] as const) {
      await db.prepare(`INSERT INTO health_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,device_model,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,granularity,physical_start_at,physical_end_at,local_offset_start_minutes,local_offset_end_minutes,civil_date,captured_at,ingested_at,missing_reason,deleted,quality_flags_json,payload_digest)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),uid,provider,provider,"origin",provider,null,"passive","field","protocol","rest",`${provider}-1`,0,"resting_heart_rate","average",value,"bpm","sample",now-1000,now-1000,120,120,"2026-07-11",now-1000,now,null,0,"[]","digest").run();
    }
    __setTestVerifier(async () => ({ uid }));
    const call = (suffix = "") => app.fetch(new Request(`https://bite.test/v1/health/presentation?windowDays=1${suffix}`, { headers: { Authorization: "Bearer test" } }), env as any);
    const automatic = await call();
    expect(automatic.status).toBe(200);
    expect(await automatic.json()).toMatchObject({ metrics: [{ metric: "resting_heart_rate", value: null, status: "conflict", selectedSource: null }], conflicts: [{ reason: "cross_provider_disagreement" }] });
    const explicit = await call("&preferredProvider=google_health");
    expect(await explicit.json()).toMatchObject({ sourcePreference: { mode: "explicit", providers: ["google_health"] }, metrics: [{ value: 80, status: "available", missingReason: "cross_provider_disagreement", confidence: "low", selectedSource: { provider: "google_health" } }] });
  });

  it("never sums overlapping lineages from the same provider", async () => {
    const now = Date.now();
    await db.prepare("INSERT INTO users(firebase_uid,created_at,civil_time_zone_id) VALUES(?,?,?)").bind(uid, now, "Europe/Rome").run();
    for (const [sourceApp, value] of [["Apple Watch", 1000], ["iPhone", 1200]] as const) {
      await db.prepare(`INSERT INTO health_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,device_model,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,granularity,physical_start_at,physical_end_at,local_offset_start_minutes,local_offset_end_minutes,civil_date,captured_at,ingested_at,missing_reason,deleted,quality_flags_json,payload_digest)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),uid,"apple_health","apple_health",sourceApp,sourceApp,null,"passive",`field-${sourceApp}`,"protocol","daily",`apple-${sourceApp}`,0,"steps","sum",value,"count","interval",now-3_600_000,now,120,120,"2026-07-11",now,now,null,0,"[]",`digest-${sourceApp}`).run();
    }
    __setTestVerifier(async () => ({ uid }));
    const response = await app.fetch(new Request("https://bite.test/v1/health/presentation?windowDays=1", { headers: { Authorization: "Bearer test" } }), env as any);
    const body = await response.json() as any;
    expect(body.metrics[0]).toMatchObject({ metric: "steps", value: null, status: "conflict", missingReason: "source_lineage_overlap", selectedSource: null });
    expect(body.metrics[0].candidates).toHaveLength(2);
    expect(body.conflicts[0]).toMatchObject({ reason: "source_lineage_overlap", providers: ["apple_health"] });
  });

  it("requires explicit civil-time semantics", async () => {
    await db.prepare("INSERT INTO users(firebase_uid,created_at) VALUES(?,?)").bind(uid, Date.now()).run();
    __setTestVerifier(async () => ({ uid }));
    const response = await app.fetch(new Request("https://bite.test/v1/health/presentation", { headers: { Authorization: "Bearer test" } }), env as any);
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: "civil_time_zone_required" });
  });

  it("Coach exposes civil-only selected measurements without inventing an epoch capture", async () => {
    const now = Date.now(), date = civilDateAtTimeZone(now, "Europe/Rome");
    await db.prepare("INSERT INTO users(firebase_uid,created_at,civil_time_zone_id) VALUES(?,?,?)").bind(uid, now, "Europe/Rome").run();
    await db.prepare(`INSERT INTO health_civil_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,device_model,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,civil_date,synced_at,ingested_at,missing_reason,deleted,quality_flags_json,payload_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),uid,"google_health","google_wearables","fitbit","Fitbit",null,"derived","dailyRhr","google_daily_rhr","daily","rhr-day",0,"resting_heart_rate","average",51,"bpm",date,now,now,null,0,"[]","civil-digest").run();
    const result = await getHealthSnapshotTool.run({}, toolContext());
    expect(result.available).toBe(true);
    expect(result.snapshot.rhr).toBe(51);
    expect(result.snapshot).not.toHaveProperty("capturedAt");
    expect(result.snapshot.sourceDetails).toEqual([{ metric: "resting_heart_rate", provider: "google_health",
      sourceFamily: "google_wearables", deviceModel: null, measurementProtocol: "google_daily_rhr",
      physiologicalContext: "daily", qualityFlags: [] }]);
  });

  it("Coach reports unavailable when every measurement is unresolved conflict", async () => {
    const now = Date.now(), date = civilDateAtTimeZone(now, "Europe/Rome");
    await db.prepare("INSERT INTO users(firebase_uid,created_at,civil_time_zone_id) VALUES(?,?,?)").bind(uid, now, "Europe/Rome").run();
    for (const [origin, value] of [["watch", 1000], ["phone", 1200]] as const) {
      await db.prepare(`INSERT INTO health_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,device_model,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,granularity,physical_start_at,physical_end_at,local_offset_start_minutes,local_offset_end_minutes,civil_date,captured_at,ingested_at,missing_reason,deleted,quality_flags_json,payload_digest)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),uid,"apple_health","apple_health",origin,origin,null,"passive",`steps-${origin}`,"protocol","daily",`steps-${origin}`,0,"steps","sum",value,"count","interval",now-1000,now,120,120,date,now,now,null,0,"[]",`digest-${origin}`).run();
    }
    const result = await getHealthSnapshotTool.run({}, toolContext());
    expect(result.available).toBe(false);
    expect(result.snapshot).not.toHaveProperty("capturedAt");
    expect(result.snapshot.steps).toBeUndefined();
    expect(result.snapshot.missing).toContain("steps");
  });

  it("selects a primary respiratory protocol without treating full, stage and daily facts as lineage overlap", async () => {
    const now = Date.now(), date = civilDateAtTimeZone(now, "Europe/Rome"); await seedUser(now);
    await insertPhysical(now, date, "respiratory_rate", "average", 15.2, "breaths/min", "google_sleep_respiratory_rate_full", "sleep", "rr-full");
    await insertPhysical(now, date, "respiratory_rate", "average", 14.8, "breaths/min", "google_sleep_respiratory_rate_deep", "deep_sleep", "rr-deep");
    await insertCivil(now, date, "respiratory_rate", "average", 15, "breaths/min", "google_daily_main_sleep_respiratory_rate", "sleep", "rr-daily", []);
    const body = await presentationBody();
    expect(body.metrics[0]).toMatchObject({ metric: "respiratory_rate", value: 15, status: "available",
      selectedSource: { measurementProtocol: "google_daily_main_sleep_respiratory_rate" } });
    expect(body.metrics[0].candidates).toHaveLength(3); expect(body.conflicts).toEqual([]);
  });

  it("keeps daily and intraday HRV protocol candidates usable while RMSSD and SDNN remain separate metrics", async () => {
    const now = Date.now(), date = civilDateAtTimeZone(now, "Europe/Rome"); await seedUser(now);
    await insertPhysical(now, date, "hrv_rmssd", "sample", 40, "ms", "google_intraday_rmssd", "unknown", "rmssd-intraday");
    await insertCivil(now, date, "hrv_rmssd", "average", 45, "ms", "google_daily_deep_sleep_rmssd", "deep_sleep", "rmssd-daily", []);
    await insertPhysical(now, date, "hrv_sdnn", "sample", 52, "ms", "google_intraday_sdnn", "unknown", "sdnn-intraday");
    const body = await presentationBody();
    expect(body.metrics.map((m: any) => m.metric).sort()).toEqual(["hrv_rmssd", "hrv_rmssd", "hrv_sdnn"]);
    expect(body.metrics.every((m: any) => m.status === "available")).toBe(true); expect(body.conflicts).toEqual([]);
  });

  it("prefers measured run VO2 over a provider-estimated daily candidate and preserves both", async () => {
    const now = Date.now(), date = civilDateAtTimeZone(now, "Europe/Rome"); await seedUser(now);
    await insertPhysical(now, date, "vo2_max", "sample", 48, "ml/kg/min", "google_run_vo2_max", "workout", "vo2-run");
    await insertPhysical(now, date, "vo2_max", "sample", 47, "ml/kg/min", "google_vo2_max_google_demographic", "unknown", "vo2-demographic");
    await insertCivil(now, date, "vo2_max", "average", 46, "ml/kg/min", "google_daily_vo2_max", "daily", "vo2-daily", ["provider_estimated"]);
    const body = await presentationBody();
    // Statistics remain separate identities; neither valid protocol is hidden
    // behind a same-provider lineage conflict.
    expect(body.metrics).toHaveLength(2); expect(body.metrics.every((m: any) => m.status === "available")).toBe(true);
    expect(body.metrics.find((m: any) => m.statistic === "sample")).toMatchObject({ value: 48,
      selectedSource: { measurementProtocol: "google_run_vo2_max" }, candidates: [{}, {}] });
    expect(body.conflicts).toEqual([]);
  });
});

function toolContext(): any {
  return { uid, env, db: {} as any, llm: {} as any, emit: { artifact() {}, thinking() {} } };
}

async function seedUser(now: number) { await db.prepare("INSERT INTO users(firebase_uid,created_at,civil_time_zone_id) VALUES(?,?,?)").bind(uid, now, "Europe/Rome").run(); }
async function insertPhysical(now: number, date: string, metric: string, statistic: string, value: number, unit: string,
  protocol: string, context: string, id: string) {
  await db.prepare(`INSERT INTO health_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,device_model,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,granularity,physical_start_at,physical_end_at,local_offset_start_minutes,local_offset_end_minutes,civil_date,captured_at,ingested_at,missing_reason,deleted,quality_flags_json,payload_digest)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),uid,"google_health","google_wearables","fitbit-source","Fitbit","Fitbit Air","derived",`${id}-field`,protocol,context,id,0,metric,statistic,value,unit,"sample",now-1000,now-1000,120,120,date,now-1000,now,null,0,"[]",`${id}-digest`).run();
}
async function insertCivil(now: number, date: string, metric: string, statistic: string, value: number, unit: string,
  protocol: string, context: string, id: string, qualityFlags: string[]) {
  await db.prepare(`INSERT INTO health_civil_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,device_model,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,civil_date,synced_at,ingested_at,missing_reason,deleted,quality_flags_json,payload_digest)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),uid,"google_health","google_wearables","fitbit-source","Fitbit","Fitbit Air","derived",`${id}-field`,protocol,context,id,0,metric,statistic,value,unit,date,now,now,null,0,JSON.stringify(qualityFlags),`${id}-digest`).run();
}
async function presentationBody(): Promise<any> {
  __setTestVerifier(async () => ({ uid }));
  const response = await app.fetch(new Request("https://bite.test/v1/health/presentation?windowDays=1", { headers: { Authorization: "Bearer test" } }), env as any);
  expect(response.status).toBe(200); return response.json();
}
