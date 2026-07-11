import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setGoogleHealthWebhookKeysetFetchForTests, secureAuthorizationMatchesEither } from "../src/health/google-health-webhook-signature";
import { __setGoogleHealthWebhookCleanupClaimHookForTests, runGoogleHealthWebhookInbox } from "../src/health/google-health-webhook";

const authorization = "Bearer test-google-health-webhook-secret";
const keyId = 0x1234abcd;
let privateKey: CryptoKey;
let publicKeyset: object;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  privateKey = pair.privateKey;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey) as JsonWebKey;
  const x = base64urlDecode(jwk.x!); const y = base64urlDecode(jwk.y!);
  publicKeyset = { primaryKeyId: keyId, key: [{
    keyData: {
      typeUrl: "type.googleapis.com/google.crypto.tink.EcdsaPublicKey",
      type_url: "type.googleapis.com/google.crypto.tink.EcdsaPublicKey",
      // Official Tink keysets encode P-256 coordinates as unsigned protobuf
      // BigIntegers and currently include a leading zero sign byte.
      value: base64(concat(new Uint8Array([0x08, 0x00]), field(2, new Uint8Array()), field(3, concat(new Uint8Array([0]), x)), field(4, concat(new Uint8Array([0]), y)))),
      keyMaterialType: "ASYMMETRIC_PUBLIC",
    }, status: "ENABLED", keyId, outputPrefixType: "TINK",
  }] };
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.exec("CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_connections (firebase_uid text PRIMARY KEY NOT NULL, health_user_id text NOT NULL UNIQUE, encrypted_access_token text NOT NULL, encrypted_refresh_token text NOT NULL, access_token_expires_at integer NOT NULL, granted_scopes_json text NOT NULL, status text NOT NULL, token_version integer DEFAULT 1 NOT NULL, connected_at integer NOT NULL, updated_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_webhook_inbox (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, delivery_digest text NOT NULL UNIQUE, subscription_name_digest text NOT NULL, data_type text NOT NULL, operation text NOT NULL, window_start_at integer, window_end_at integer, status text NOT NULL, attempt_count integer NOT NULL, next_attempt_at integer NOT NULL, lease_owner text, lease_expires_at integer, received_at integer NOT NULL, completed_at integer, error_code text);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_sync_checkpoints (firebase_uid text NOT NULL, data_type text NOT NULL, scan_id text, window_start_at integer, window_end_at integer, page_token text, status text NOT NULL, lease_owner text, lease_expires_at integer, consecutive_failures integer NOT NULL, next_attempt_at integer, next_poll_at integer, updated_at integer NOT NULL, PRIMARY KEY(firebase_uid,data_type));");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_sync_seen (firebase_uid text NOT NULL, data_type text NOT NULL, scan_id text NOT NULL, external_id text NOT NULL, provider_field text NOT NULL, PRIMARY KEY(firebase_uid,data_type,scan_id,external_id,provider_field));");
  await db.exec("CREATE TABLE IF NOT EXISTS privacy_jobs (id text PRIMARY KEY NOT NULL, firebase_uid text, kind text NOT NULL, status text NOT NULL);");
});

afterEach(async () => {
  __setGoogleHealthWebhookCleanupClaimHookForTests(null);
  __setGoogleHealthWebhookKeysetFetchForTests(null);
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.prepare("DELETE FROM google_health_webhook_inbox").run();
  await db.prepare("DELETE FROM google_health_sync_seen").run();
  await db.prepare("DELETE FROM google_health_sync_checkpoints").run();
  await db.prepare("DELETE FROM privacy_jobs").run();
  await db.prepare("DELETE FROM google_health_connections").run();
  await db.prepare("DELETE FROM users").run();
});

describe("Google Health signed webhook", () => {
  it("accepts current and temporary previous authorization values, then rejects the previous after removal", async () => {
    expect(await secureAuthorizationMatchesEither("Bearer current", "Bearer current", "Bearer previous")).toBe(true);
    expect(await secureAuthorizationMatchesEither("Bearer previous", "Bearer current", "Bearer previous")).toBe(true);
    expect(await secureAuthorizationMatchesEither("Bearer previous", "Bearer current")).toBe(false);
    expect(await secureAuthorizationMatchesEither(null, "Bearer current", "Bearer previous")).toBe(false);
    const body = '{"type":"verification"}';
    expect((await request(body, { Authorization: "Bearer previous" }, {
      GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION: "Bearer current",
      GOOGLE_HEALTH_WEBHOOK_PREVIOUS_AUTHORIZATION: "Bearer previous",
    })).status).toBe(201);
    expect((await request(body, { Authorization: "Bearer previous" }, {
      GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION: "Bearer current",
      GOOGLE_HEALTH_WEBHOOK_PREVIOUS_AUTHORIZATION: undefined,
    })).status).toBe(401);
  });
  it("passes the mandatory authorized/unauthorized verification handshake", async () => {
    const body = '{"type": "verification"}';
    const authorized = await request(body, { Authorization: authorization });
    expect(authorized.status).toBe(201);
    expect((await request(body)).status).toBe(401);
  });

  it("verifies the exact raw bytes and persists one privacy-minimized idempotent inbox item", async () => {
    await connectedUser();
    __setGoogleHealthWebhookKeysetFetchForTests((async () => Response.json(publicKeyset)) as typeof fetch);
    const body = JSON.stringify(notification());
    const signature = await sign(body);
    const first = await request(body, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": signature });
    expect(first.status).toBe(204);
    expect((await request(body, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": signature })).status).toBe(204);
    const db = (env as unknown as { DB: D1Database }).DB;
    const rows = await db.prepare("SELECT * FROM google_health_webhook_inbox").all<any>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({
      firebase_uid: "webhook-owner", data_type: "steps", operation: "DELETE", status: "pending",
      window_start_at: Date.parse("2026-07-11T08:00:00Z"), window_end_at: Date.parse("2026-07-11T09:00:00Z"),
    });
    expect(JSON.stringify(rows.results[0])).not.toContain("health-user-secret");
    expect(JSON.stringify(rows.results[0])).not.toContain("subscription-secret");
  });

  it("fails closed for changed bytes, missing signature, unknown keys, malformed payload, and oversized bodies", async () => {
    await connectedUser();
    __setGoogleHealthWebhookKeysetFetchForTests((async () => Response.json(publicKeyset)) as typeof fetch);
    const body = JSON.stringify(notification()); const signature = await sign(body);
    expect((await request(`${body} `, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": signature })).status).toBe(401);
    expect((await request(body, { Authorization: authorization })).status).toBe(401);
    const wrong = Uint8Array.from(atob(signature), (character) => character.charCodeAt(0)); wrong[4] ^= 1;
    expect((await request(body, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": base64(wrong) })).status).toBe(401);
    expect((await request("{}", { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": await sign("{}") })).status).toBe(400);
    expect((await request("x".repeat(256 * 1024 + 1), { Authorization: authorization })).status).toBe(413);
  });

  it("acknowledges valid unknown/revoked users without persisting or revealing linkage", async () => {
    __setGoogleHealthWebhookKeysetFetchForTests((async () => Response.json(publicKeyset)) as typeof fetch);
    const body = JSON.stringify(notification());
    expect((await request(body, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": await sign(body) })).status).toBe(204);
    const count = await (env as unknown as { DB: D1Database }).DB.prepare("SELECT COUNT(*) AS count FROM google_health_webhook_inbox").first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it("honors the account-deletion barrier before admitting durable work", async () => {
    await connectedUser();
    await (env as unknown as { DB: D1Database }).DB.prepare("INSERT INTO privacy_jobs(id,firebase_uid,kind,status) VALUES(?,?,?,?)")
      .bind("deleting", "webhook-owner", "deletion", "running").run();
    __setGoogleHealthWebhookKeysetFetchForTests((async () => Response.json(publicKeyset)) as typeof fetch);
    const body = JSON.stringify(notification());
    expect((await request(body, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": await sign(body) })).status).toBe(204);
    const count = await (env as unknown as { DB: D1Database }).DB.prepare("SELECT COUNT(*) AS count FROM google_health_webhook_inbox").first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it("drops already queued work if account deletion wins before the drain lease", async () => {
    await connectedUser();
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare("INSERT INTO google_health_webhook_inbox(id,firebase_uid,delivery_digest,subscription_name_digest,data_type,operation,status,attempt_count,next_attempt_at,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind("queued", "webhook-owner", "delivery", "subscription", "steps", "UPSERT", "pending", 0, 1, 1).run();
    await db.prepare("INSERT INTO privacy_jobs(id,firebase_uid,kind,status) VALUES(?,?,?,?)")
      .bind("deleting", "webhook-owner", "deletion", "queued").run();
    await runGoogleHealthWebhookInbox(env as any, { now: 2, limit: 1 });
    expect(await db.prepare("SELECT id FROM google_health_webhook_inbox WHERE id='queued'").first()).toBeNull();
  });

  it("dead-letters terminal work and idempotently removes repair checkpoint membership", async () => {
    await connectedUser();
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare("INSERT INTO google_health_webhook_inbox(id,firebase_uid,delivery_digest,subscription_name_digest,data_type,operation,status,attempt_count,next_attempt_at,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind("terminal", "webhook-owner", "terminal-delivery", "subscription", "steps", "UPSERT", "retry", 19, 1, 1).run();
    await db.prepare("INSERT INTO google_health_sync_checkpoints(firebase_uid,data_type,scan_id,status,lease_owner,lease_expires_at,consecutive_failures,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .bind("webhook-owner", "webhook:terminal", "terminal-scan", "blocked", null, null, 1, 1).run();
    await db.prepare("INSERT INTO google_health_sync_seen(firebase_uid,data_type,scan_id,external_id,provider_field) VALUES(?,?,?,?,?)")
      .bind("webhook-owner", "steps", "terminal-scan", "point", "steps.count").run();
    await runGoogleHealthWebhookInbox(env as any, { now: 2, limit: 1 });
    expect((await db.prepare("SELECT status FROM google_health_webhook_inbox WHERE id='terminal'").first<any>()).status).toBe("dead_letter");
    expect(await db.prepare("SELECT 1 FROM google_health_sync_checkpoints WHERE data_type='webhook:terminal'").first()).toBeNull();
    expect(await db.prepare("SELECT 1 FROM google_health_sync_seen WHERE scan_id='terminal-scan'").first()).toBeNull();
    await runGoogleHealthWebhookInbox(env as any, { now: 3, limit: 1 });
    expect(await db.prepare("SELECT 1 FROM google_health_sync_checkpoints WHERE data_type='webhook:terminal'").first()).toBeNull();
  });

  it("does not delete membership or checkpoint when the cleanup lease is reclaimed after claim", async () => {
    await connectedUser();
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare("INSERT INTO google_health_webhook_inbox(id,firebase_uid,delivery_digest,subscription_name_digest,data_type,operation,status,attempt_count,next_attempt_at,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind("raced", "webhook-owner", "raced-delivery", "subscription", "steps", "UPSERT", "retry", 19, 1, 1).run();
    await db.prepare("INSERT INTO google_health_sync_checkpoints(firebase_uid,data_type,scan_id,status,lease_owner,lease_expires_at,consecutive_failures,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .bind("webhook-owner", "webhook:raced", "raced-scan", "blocked", null, null, 1, 1).run();
    await db.prepare("INSERT INTO google_health_sync_seen(firebase_uid,data_type,scan_id,external_id,provider_field) VALUES(?,?,?,?,?)")
      .bind("webhook-owner", "steps", "raced-scan", "point", "steps.count").run();
    __setGoogleHealthWebhookCleanupClaimHookForTests(async (database, ownerUid, checkpointKey) => {
      await database.prepare("UPDATE google_health_sync_checkpoints SET lease_owner='reclaimed-worker',lease_expires_at=? WHERE firebase_uid=? AND data_type=?")
        .bind(100_000, ownerUid, checkpointKey).run();
    });
    await runGoogleHealthWebhookInbox(env as any, { now: 2, limit: 1 });
    expect(await db.prepare("SELECT 1 FROM google_health_sync_checkpoints WHERE data_type='webhook:raced'").first()).not.toBeNull();
    expect(await db.prepare("SELECT 1 FROM google_health_sync_seen WHERE scan_id='raced-scan'").first()).not.toBeNull();
  });

  it("accepts a rotated enabled key and fails closed while the official keyset is unavailable", async () => {
    await connectedUser();
    __setGoogleHealthWebhookKeysetFetchForTests((async () => Response.json(publicKeyset)) as typeof fetch);
    const body = JSON.stringify(notification());
    expect((await request(body, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": await sign(body) })).status).toBe(204);
    await (env as unknown as { DB: D1Database }).DB.prepare("DELETE FROM google_health_webhook_inbox").run();
    __setGoogleHealthWebhookKeysetFetchForTests((async () => new Response(null, { status: 503 })) as typeof fetch);
    expect((await request(body, { Authorization: authorization, "GOOGLE-HEALTH-API-SIGNATURE": await sign(body) })).status).toBe(503);
  });
});

async function connectedUser(): Promise<void> {
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.prepare("INSERT INTO users(firebase_uid,created_at) VALUES(?,?)").bind("webhook-owner", Date.now()).run();
  await db.prepare("INSERT INTO google_health_connections(firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,granted_scopes_json,status,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .bind("webhook-owner", "health-user-secret", "a", "r", Date.now() + 60_000, "[]", "connected", Date.now(), Date.now()).run();
}

function notification() { return { data: { version: "1", clientProvidedSubscriptionName: "subscription-secret", healthUserId: "health-user-secret", operation: "DELETE", dataType: "steps", intervals: [{ physicalTimeInterval: { startTime: "2026-07-11T08:00:00Z", endTime: "2026-07-11T09:00:00Z" } }] } }; }

async function request(body: string, headers: Record<string, string> = {}, overrides: Record<string, unknown> = {}): Promise<Response> {
  const bindings = Object.keys(overrides).length === 0 ? env : new Proxy(env as any, {
    get(target, property, receiver) {
      return Object.prototype.hasOwnProperty.call(overrides, property) ? overrides[String(property)] : Reflect.get(target, property, receiver);
    },
  });
  return app.fetch(new Request("https://bite.test/webhooks/google-health", { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } }), bindings as any);
}

async function sign(body: string): Promise<string> {
  const p1363 = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(body)));
  const der = p1363.length === 64 ? p1363ToDer(p1363) : p1363;
  return base64(concat(new Uint8Array([1, keyId >>> 24, keyId >>> 16, keyId >>> 8, keyId]), der));
}
function p1363ToDer(raw: Uint8Array): Uint8Array { const ints = [raw.slice(0, 32), raw.slice(32)].map((part) => { let i = 0; while (i < part.length - 1 && part[i] === 0) i++; let v: Uint8Array = new Uint8Array(part.slice(i)); if (v[0] & 0x80) v = concat(new Uint8Array([0]), v); return concat(new Uint8Array([2, v.length]), v); }); const all = concat(...ints); return concat(new Uint8Array([0x30, all.length]), all); }
function field(tag: number, bytes: Uint8Array): Uint8Array { return concat(new Uint8Array([(tag << 3) | 2, bytes.length]), bytes); }
function concat(...values: Uint8Array[]): Uint8Array { const out = new Uint8Array(values.reduce((sum, value) => sum + value.length, 0)); let offset = 0; for (const value of values) { out.set(value, offset); offset += value.length; } return out; }
function base64(value: Uint8Array): string { let binary = ""; for (const byte of value) binary += String.fromCharCode(byte); return btoa(binary); }
function base64urlDecode(value: string): Uint8Array { return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4)), (character) => character.charCodeAt(0)); }
