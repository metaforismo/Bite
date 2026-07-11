import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { normalizeGoogleDevice } from "../src/health/google-health-devices";
import { GOOGLE_HEALTH_SCOPES } from "../src/oauth/google-health-client";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";

const db = (env as unknown as { DB: D1Database }).DB;
const uid = "device-route-user";
beforeAll(async () => {
  await db.exec("CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text, created_at integer NOT NULL, profile_json text, profile_updated_at integer, civil_time_zone_id text);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_connections (firebase_uid text PRIMARY KEY NOT NULL, health_user_id text NOT NULL UNIQUE, encrypted_access_token text NOT NULL, encrypted_refresh_token text NOT NULL, access_token_expires_at integer NOT NULL, granted_scopes_json text NOT NULL, status text NOT NULL, token_version integer DEFAULT 1 NOT NULL, connected_at integer NOT NULL, updated_at integer NOT NULL, last_refresh_at integer, last_sync_at integer, error_code text, revocation_requested_at integer);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_device_caches (firebase_uid text PRIMARY KEY NOT NULL, devices_json text NOT NULL, fetched_at integer NOT NULL, expires_at integer NOT NULL);");
});
afterEach(async () => { __setTestVerifier(null); await db.prepare("DELETE FROM google_health_device_caches WHERE firebase_uid=?").bind(uid).run(); await db.prepare("DELETE FROM google_health_connections WHERE firebase_uid=?").bind(uid).run(); await db.prepare("DELETE FROM users WHERE firebase_uid=?").bind(uid).run(); });

describe("Google Health paired devices", () => {
  it("requests the official settings permission", () => {
    expect(GOOGLE_HEALTH_SCOPES).toContain("https://www.googleapis.com/auth/googlehealth.settings.readonly");
  });

  it("preserves unknown enums while excluding hardware identifiers and raw fields", async () => {
    const result = await normalizeGoogleDevice("tenant-a", {
      name: "users/me/pairedDevices/internal-resource", deviceVersion: "Fitbit Air",
      deviceType: "FUTURE_RING", batteryLevel: 87, batteryStatus: "High", lastSyncTime: "2026-07-11T10:00:00Z",
      features: ["FUTURE_SIGNAL", "FUTURE_SIGNAL", "HEART_RATE"], macAddress: "AA:BB:CC:DD:EE:FF",
      serialNumber: "secret-serial",
    });
    expect(result).toMatchObject({ productName: "Fitbit Air", deviceType: "FUTURE_RING", batteryPercent: 87,
      features: ["FUTURE_SIGNAL", "HEART_RATE"] });
    expect(result?.id).toMatch(/^[a-f0-9]{32}$/);
    expect(JSON.stringify(result)).not.toContain("AA:BB");
    expect(JSON.stringify(result)).not.toContain("secret-serial");
    expect((await normalizeGoogleDevice("tenant-b", { name: "users/me/pairedDevices/internal-resource" }))?.id).not.toBe(result?.id);
  });

  it("drops malformed records without inventing identity", async () => {
    expect(await normalizeGoogleDevice("tenant-a", { productName: "Unknown" })).toBeNull();
    expect(await normalizeGoogleDevice("tenant-a", { name: "x", batteryLevel: 101 })).toBeNull();
  });

  it("serves only the authenticated tenant's unexpired normalized cache", async () => {
    const now = Date.now();
    await db.prepare("INSERT INTO users(firebase_uid,created_at) VALUES(?,?)").bind(uid, now).run();
    await db.prepare("INSERT INTO google_health_connections(firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,granted_scopes_json,status,token_version,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(uid, "health-device-route", "cipher", "cipher", now + 60_000, JSON.stringify(GOOGLE_HEALTH_SCOPES), "connected", 1, now, now).run();
    const devices = [{ id: "opaque", productName: "Fitbit Air", deviceType: "TRACKER", batteryPercent: 80, lastSyncAt: now, features: ["HEART_RATE"] }];
    await db.prepare("INSERT INTO google_health_device_caches(firebase_uid,devices_json,fetched_at,expires_at) VALUES(?,?,?,?)")
      .bind(uid, JSON.stringify(devices), now, now + 60_000).run();
    __setTestVerifier(async () => ({ uid }));
    const response = await app.fetch(new Request("https://bite.test/v1/integrations/google-health/devices", { headers: { Authorization: "Bearer test" } }), env as any);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ schemaVersion: 1, status: "fresh", devices });
  });
});
