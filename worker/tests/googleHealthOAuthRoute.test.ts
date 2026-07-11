import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";
import { __setGoogleHealthFetchForTests, GOOGLE_HEALTH_SCOPES } from "../src/oauth/google-health-client";
import { decryptGoogleSecret, encryptGoogleSecret, sha256Base64Url, sha256Hex } from "../src/oauth/google-health-crypto";
import {
  retryPendingGoogleHealthRevocations,
  validateGoogleOAuthEnvironment,
} from "../src/routes/google-health-oauth";

const uid = "google-oauth-route-user";
const masterKey = "11".repeat(32);

beforeAll(async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.exec("CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text, created_at integer NOT NULL, profile_json text, profile_updated_at integer, civil_time_zone_id text);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, measurement_window_seconds integer, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, granularity text NOT NULL, physical_start_at integer NOT NULL, physical_end_at integer NOT NULL, time_zone_start_id text, time_zone_end_id text, local_offset_start_minutes integer NOT NULL, local_offset_end_minutes integer NOT NULL, civil_date text NOT NULL, captured_at integer NOT NULL, synced_at integer, ingested_at integer NOT NULL, sample_count integer, expected_sample_count integer, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS health_civil_observations (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, provider text NOT NULL, source_family text NOT NULL, source_origin_id text NOT NULL, source_app text NOT NULL, device_model text, recording_method text NOT NULL, provider_field text NOT NULL, measurement_protocol text NOT NULL, physiological_context text NOT NULL, provider_algorithm_version text, external_id text NOT NULL, revision integer NOT NULL, metric text NOT NULL, statistic text NOT NULL, value real, unit text NOT NULL, civil_date text NOT NULL, synced_at integer NOT NULL, ingested_at integer NOT NULL, missing_reason text, deleted integer DEFAULT false NOT NULL, quality_flags_json text DEFAULT '[]' NOT NULL, provider_metadata_json text DEFAULT '{}' NOT NULL, payload_digest text NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_oauth_attempts (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, state_hash text NOT NULL UNIQUE, encrypted_code_verifier text NOT NULL, requested_scopes_json text NOT NULL, status text NOT NULL, created_at integer NOT NULL, expires_at integer NOT NULL, claimed_at integer, completed_at integer, error_code text);");
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS google_health_oauth_one_pending_per_user_idx ON google_health_oauth_attempts (firebase_uid) WHERE status = 'pending';");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_connections (firebase_uid text PRIMARY KEY NOT NULL, health_user_id text NOT NULL UNIQUE, encrypted_access_token text NOT NULL, encrypted_refresh_token text NOT NULL, access_token_expires_at integer NOT NULL, granted_scopes_json text NOT NULL, status text NOT NULL, token_version integer DEFAULT 1 NOT NULL, connected_at integer NOT NULL, updated_at integer NOT NULL, last_refresh_at integer, last_sync_at integer, error_code text, revocation_requested_at integer);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_device_caches (firebase_uid text PRIMARY KEY NOT NULL, devices_json text NOT NULL, fetched_at integer NOT NULL, expires_at integer NOT NULL);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_sync_checkpoints (firebase_uid text NOT NULL, data_type text NOT NULL, high_watermark_at integer, scan_id text, window_start_at integer, window_end_at integer, page_token text, status text DEFAULT 'idle' NOT NULL, lease_owner text, lease_expires_at integer, consecutive_failures integer DEFAULT 0 NOT NULL, next_attempt_at integer, next_poll_at integer, last_success_at integer, last_error_code text, quarantined_count integer DEFAULT 0 NOT NULL, updated_at integer NOT NULL, PRIMARY KEY(firebase_uid,data_type));");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_sync_seen (firebase_uid text NOT NULL, data_type text NOT NULL, scan_id text NOT NULL, external_id text NOT NULL, provider_field text NOT NULL, PRIMARY KEY(firebase_uid,data_type,scan_id,external_id,provider_field));");
});

afterEach(async () => {
  __setTestVerifier(null);
  __setGoogleHealthFetchForTests(null);
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.prepare("DELETE FROM google_health_oauth_attempts").run();
  await db.prepare("DELETE FROM google_health_connections").run();
  await db.prepare("DELETE FROM google_health_device_caches").run();
  await db.prepare("DELETE FROM google_health_sync_seen").run();
  await db.prepare("DELETE FROM google_health_sync_checkpoints").run();
  await db.prepare("DELETE FROM health_observations").run();
  await db.prepare("DELETE FROM health_civil_observations").run();
  await db.prepare("DELETE FROM users").run();
});

async function authenticatedRequest(path: string, init: RequestInit = {}): Promise<Response> {
  __setTestVerifier(async () => ({ uid }));
  return await app.fetch(new Request(`https://bite.test${path}`, {
    ...init,
    headers: { Authorization: "Bearer test", ...(init.headers ?? {}) },
  }), env as unknown as Record<string, unknown>);
}

async function startAuthorization(): Promise<{ response: Response; body: any; url: URL }> {
  const response = await authenticatedRequest("/v1/integrations/google-health/authorization-sessions", { method: "POST" });
  const body = await response.json() as any;
  return { response, body, url: new URL(body.authorizationURL) };
}

function googleFetch(options: {
  scopes?: string[];
  includeRefresh?: boolean;
  identity?: string;
  revokeStatus?: number;
} = {}): { fetch: typeof fetch; calls: Array<{ url: string; body: string }> } {
  const calls: Array<{ url: string; body: string }> = [];
  const mock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body ?? "") });
    if (url.endsWith("/token")) {
      return Response.json({
        access_token: "google-access-token",
        refresh_token: options.includeRefresh === false ? undefined : "google-refresh-token",
        expires_in: 3600,
        token_type: "Bearer",
        scope: (options.scopes ?? [...GOOGLE_HEALTH_SCOPES]).join(" "),
      });
    }
    if (url.includes("/identity")) return Response.json({ healthUserId: options.identity ?? "health-user-1" });
    if (url.endsWith("/revoke")) return new Response(null, { status: options.revokeStatus ?? 200 });
    return new Response(null, { status: 500 });
  }) as typeof fetch;
  return { fetch: mock, calls };
}

describe("Google Health OAuth routes", () => {
  it("fails closed for placeholder or redirect-injection configuration", () => {
    const valid = env as any;
    expect(() => validateGoogleOAuthEnvironment(valid)).not.toThrow();
    for (const override of [
      { GOOGLE_HEALTH_CLIENT_ID: "YOUR_CLIENT" },
      { GOOGLE_HEALTH_REDIRECT_URI: "http://bite.test/oauth/google-health/callback" },
      { GOOGLE_HEALTH_REDIRECT_URI: "https://user:pass@bite.test/oauth/google-health/callback" },
      { GOOGLE_HEALTH_REDIRECT_URI: "https://bite.test:444/oauth/google-health/callback" },
      { GOOGLE_HEALTH_REDIRECT_URI: "https://bite.test/other" },
      { GOOGLE_HEALTH_REDIRECT_URI: "https://your_worker_domain/oauth/google-health/callback" },
      { GOOGLE_HEALTH_APP_CALLBACK_URL: "evil.oauth://google-health" },
      { GOOGLE_HEALTH_APP_CALLBACK_URL: "com.giannicolafrancesco.bite.oauth://google-health/path" },
      { GOOGLE_HEALTH_APP_CALLBACK_URL: "com.giannicolafrancesco.bite.oauth://google-health:99" },
    ]) {
      expect(() => validateGoogleOAuthEnvironment({ ...valid, ...override })).toThrow();
    }
  });

  it("requires Firebase auth to start", async () => {
    const response = await app.fetch(new Request("https://bite.test/v1/integrations/google-health/authorization-sessions", { method: "POST" }), env as unknown as Record<string, unknown>);
    expect(response.status).toBe(401);
  });

  it("stores only hashed state and an attempt-bound encrypted PKCE verifier", async () => {
    const started = await startAuthorization();
    expect(started.response.status).toBe(200);
    expect(started.url.origin + started.url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(started.url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(started.url.searchParams.get("scope")?.split(" ").sort()).toEqual([...GOOGLE_HEALTH_SCOPES].sort());
    const state = started.url.searchParams.get("state")!;
    const row = await (env as unknown as { DB: D1Database }).DB.prepare(
      "SELECT state_hash, encrypted_code_verifier FROM google_health_oauth_attempts WHERE id = ?"
    ).bind(started.body.attemptID).first<{ state_hash: string; encrypted_code_verifier: string }>();
    expect(row?.state_hash).toBe(await sha256Hex(state));
    expect(JSON.stringify(row)).not.toContain(state);
    const verifier = await decryptGoogleSecret(
      row!.encrypted_code_verifier, uid, "code_verifier", started.body.attemptID, masterKey
    );
    expect(started.url.searchParams.get("code_challenge")).toBe(await sha256Base64Url(verifier));
    await expect(decryptGoogleSecret(
      row!.encrypted_code_verifier, uid, "code_verifier", "different-attempt", masterKey
    )).rejects.toThrow();
  });

  it("allows at most one pending attempt and consumes denial exactly once", async () => {
    const started = await startAuthorization();
    const second = await authenticatedRequest("/v1/integrations/google-health/authorization-sessions", { method: "POST" });
    expect(second.status).toBe(409);
    const state = started.url.searchParams.get("state")!;
    const denied = await app.fetch(new Request(`https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(state)}&error=access_denied`), env as unknown as Record<string, unknown>);
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain("outcome=denied");
    const replay = await app.fetch(new Request(`https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(state)}&code=secret-code`), env as unknown as Record<string, unknown>);
    expect(replay.headers.get("location")).toContain("outcome=failed");
  });

  it("disconnect cancels a pending authorization before its callback can connect", async () => {
    const transport = googleFetch();
    __setGoogleHealthFetchForTests(transport.fetch);
    const started = await startAuthorization();
    const disconnected = await authenticatedRequest(
      "/v1/integrations/google-health?deleteImportedData=true",
      { method: "DELETE" }
    );
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toMatchObject({
      status: "disconnected",
      deletedImportedData: true,
      googleRevocationConfirmed: true,
    });

    const callback = await app.fetch(new Request(
      `https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(started.url.searchParams.get("state")!)}&code=code`
    ), env as unknown as Record<string, unknown>);
    expect(callback.headers.get("location")).toContain("outcome=failed");
    expect(transport.calls).toHaveLength(0);
    const db = (env as unknown as { DB: D1Database }).DB;
    expect((await db.prepare("SELECT status FROM google_health_oauth_attempts WHERE id = ?")
      .bind(started.body.attemptID).first<{ status: string }>())?.status).toBe("cancelled");
    expect(await db.prepare("SELECT firebase_uid FROM google_health_connections WHERE firebase_uid = ?")
      .bind(uid).first()).toBeNull();
  });

  it("disconnect wins after a callback has claimed state but before connection persistence", async () => {
    let signalExchangeStarted!: () => void;
    const exchangeStarted = new Promise<void>((resolve) => { signalExchangeStarted = resolve; });
    let resumeExchange!: () => void;
    const exchangeMayFinish = new Promise<void>((resolve) => { resumeExchange = resolve; });
    __setGoogleHealthFetchForTests((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        signalExchangeStarted();
        await exchangeMayFinish;
        return Response.json({
          access_token: "google-access-token",
          refresh_token: "google-refresh-token",
          expires_in: 3600,
          token_type: "Bearer",
          scope: GOOGLE_HEALTH_SCOPES.join(" "),
        });
      }
      if (url.includes("/identity")) return Response.json({ healthUserId: "health-user-1" });
      return new Response(null, { status: 500 });
    }) as typeof fetch);

    const started = await startAuthorization();
    const callbackPromise = app.fetch(new Request(
      `https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(started.url.searchParams.get("state")!)}&code=code`
    ), env as unknown as Record<string, unknown>);
    await exchangeStarted;

    const disconnected = await authenticatedRequest(
      "/v1/integrations/google-health?deleteImportedData=true",
      { method: "DELETE" }
    );
    expect(disconnected.status).toBe(200);
    resumeExchange();

    const callback = await callbackPromise;
    expect(callback.headers.get("location")).toContain("outcome=failed");
    const db = (env as unknown as { DB: D1Database }).DB;
    expect((await db.prepare("SELECT status FROM google_health_oauth_attempts WHERE id = ?")
      .bind(started.body.attemptID).first<{ status: string }>())?.status).toBe("cancelled");
    expect(await db.prepare("SELECT firebase_uid FROM google_health_connections WHERE firebase_uid = ?")
      .bind(uid).first()).toBeNull();
  });

  it("callback refuses a claimed flow while revocation is pending", async () => {
    const transport = googleFetch();
    __setGoogleHealthFetchForTests(transport.fetch);
    const started = await startAuthorization();
    const db = (env as unknown as { DB: D1Database }).DB;
    const access = await encryptGoogleSecret("access", uid, "access_token", "connection", masterKey);
    const refresh = await encryptGoogleSecret("refresh", uid, "refresh_token", "connection", masterKey);
    await db.prepare("INSERT INTO google_health_connections(firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,granted_scopes_json,status,token_version,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(uid, "health-user-1", access, refresh, Date.now() + 1000, "[]", "revocation_pending", 1, Date.now(), Date.now()).run();

    const callback = await app.fetch(new Request(
      `https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(started.url.searchParams.get("state")!)}&code=code`
    ), env as unknown as Record<string, unknown>);
    expect(callback.headers.get("location")).toContain("outcome=failed");
    expect(transport.calls).toHaveLength(0);
    expect((await db.prepare("SELECT status FROM google_health_connections WHERE firebase_uid = ?")
      .bind(uid).first<{ status: string }>())?.status).toBe("revocation_pending");
  });

  it("rejects unknown and duplicate state without calling Google", async () => {
    const transport = googleFetch();
    __setGoogleHealthFetchForTests(transport.fetch);
    const unknown = await app.fetch(new Request("https://bite.test/oauth/google-health/callback?state=unknown&code=code"), env as unknown as Record<string, unknown>);
    expect(unknown.status).toBe(400);
    const duplicate = await app.fetch(new Request("https://bite.test/oauth/google-health/callback?state=a&state=b&code=code"), env as unknown as Record<string, unknown>);
    expect(duplicate.status).toBe(400);
    expect(transport.calls).toHaveLength(0);
    expect(unknown.headers.get("cache-control")).toBe("no-store");
  });

  it("claims simultaneous callbacks once", async () => {
    const transport = googleFetch();
    __setGoogleHealthFetchForTests(transport.fetch);
    const started = await startAuthorization();
    const state = encodeURIComponent(started.url.searchParams.get("state")!);
    const callbackURL = `https://bite.test/oauth/google-health/callback?state=${state}&code=code`;
    const responses = await Promise.all([
      app.fetch(new Request(callbackURL), env as unknown as Record<string, unknown>),
      app.fetch(new Request(callbackURL), env as unknown as Record<string, unknown>),
    ]);
    const locations = responses.map((response) => response.headers.get("location"));
    expect(locations.filter((location) => location?.includes("outcome=connected"))).toHaveLength(1);
    expect(locations.filter((location) => location?.includes("outcome=failed"))).toHaveLength(1);
    expect(transport.calls).toHaveLength(2);
  });

  it("connects with partial scopes and never leaks OAuth secrets in callback", async () => {
    const transport = googleFetch({ scopes: [GOOGLE_HEALTH_SCOPES[2]] });
    __setGoogleHealthFetchForTests(transport.fetch);
    const started = await startAuthorization();
    const state = started.url.searchParams.get("state")!;
    const callback = await app.fetch(new Request(`https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(state)}&code=secret-code`), env as unknown as Record<string, unknown>);
    expect(callback.status).toBe(302);
    const location = callback.headers.get("location")!;
    expect(location).toContain(`attempt_id=${started.body.attemptID}`);
    expect(location).toContain("outcome=connected");
    expect(location).not.toContain("secret-code");
    expect(location).not.toContain(state);
    expect(callback.headers.get("cache-control")).toBe("no-store");
    expect(callback.headers.get("referrer-policy")).toBe("no-referrer");
    const status = await authenticatedRequest("/v1/integrations/google-health");
    expect(await status.json()).toMatchObject({
      status: "connected",
      grantedScopes: [GOOGLE_HEALTH_SCOPES[2]],
      missingScopes: [GOOGLE_HEALTH_SCOPES[0], GOOGLE_HEALTH_SCOPES[1], GOOGLE_HEALTH_SCOPES[3]],
    });
    const row = await (env as unknown as { DB: D1Database }).DB.prepare(
      "SELECT encrypted_access_token, encrypted_refresh_token FROM google_health_connections WHERE firebase_uid = ?"
    ).bind(uid).first<Record<string, string>>();
    expect(JSON.stringify(row)).not.toContain("google-access-token");
    expect(JSON.stringify(row)).not.toContain("google-refresh-token");
    expect(transport.calls).toHaveLength(2);
  });

  it("fails closed when the initial exchange omits a refresh token", async () => {
    const transport = googleFetch({ includeRefresh: false });
    __setGoogleHealthFetchForTests(transport.fetch);
    const started = await startAuthorization();
    const callback = await app.fetch(new Request(`https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(started.url.searchParams.get("state")!)}&code=code`), env as unknown as Record<string, unknown>);
    expect(callback.headers.get("location")).toContain("outcome=failed");
    const status = await authenticatedRequest("/v1/integrations/google-health");
    expect(await status.json()).toMatchObject({ status: "disconnected" });
  });

  it("requires a new refresh token when reconnecting after invalid_grant", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare("INSERT INTO users(firebase_uid, created_at) VALUES(?, ?)").bind(uid, Date.now()).run();
    const access = await encryptGoogleSecret("access", uid, "access_token", "connection", masterKey);
    const refresh = await encryptGoogleSecret("known-invalid", uid, "refresh_token", "connection", masterKey);
    await db.prepare("INSERT INTO google_health_connections(firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,granted_scopes_json,status,token_version,connected_at,updated_at,error_code) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .bind(uid, "health-user-1", access, refresh, 1, "[]", "reauthorization_required", 1, 1, 1, "invalid_grant").run();
    __setGoogleHealthFetchForTests(googleFetch({ includeRefresh: false }).fetch);
    const started = await startAuthorization();
    expect(started.url.searchParams.get("prompt")).toBe("consent");
    const callback = await app.fetch(new Request(`https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(started.url.searchParams.get("state")!)}&code=code`), env as unknown as Record<string, unknown>);
    expect(callback.headers.get("location")).toContain("outcome=failed");
    expect((await db.prepare("SELECT status FROM google_health_connections WHERE firebase_uid = ?").bind(uid).first<{ status: string }>())?.status)
      .toBe("reauthorization_required");
  });

  it("does not allow a Firebase user to silently switch Google accounts", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare("INSERT INTO users(firebase_uid, created_at) VALUES(?, ?)").bind(uid, Date.now()).run();
    const access = await encryptGoogleSecret("access", uid, "access_token", "connection", masterKey);
    const refresh = await encryptGoogleSecret("refresh", uid, "refresh_token", "connection", masterKey);
    await db.prepare("INSERT INTO google_health_connections(firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,granted_scopes_json,status,token_version,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(uid, "health-old", access, refresh, Date.now() + 1000, "[]", "connected", 1, Date.now(), Date.now()).run();
    const transport = googleFetch({ identity: "health-new" });
    __setGoogleHealthFetchForTests(transport.fetch);
    const started = await startAuthorization();
    const callback = await app.fetch(new Request(`https://bite.test/oauth/google-health/callback?state=${encodeURIComponent(started.url.searchParams.get("state")!)}&code=code`), env as unknown as Record<string, unknown>);
    expect(callback.headers.get("location")).toContain("outcome=failed");
    const row = await db.prepare("SELECT health_user_id FROM google_health_connections WHERE firebase_uid = ?").bind(uid).first<{ health_user_id: string }>();
    expect(row?.health_user_id).toBe("health-old");
  });

  it("deletes imported data immediately when remote revocation must retry", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare("INSERT INTO users(firebase_uid, created_at) VALUES(?, ?)").bind(uid, Date.now()).run();
    const access = await encryptGoogleSecret("access", uid, "access_token", "connection", masterKey);
    const refresh = await encryptGoogleSecret("refresh", uid, "refresh_token", "connection", masterKey);
    await db.prepare("INSERT INTO google_health_connections(firebase_uid,health_user_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,granted_scopes_json,status,token_version,connected_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(uid, "health-user-1", access, refresh, Date.now() + 1000, "[]", "connected", 1, Date.now(), Date.now()).run();
    await db.prepare("INSERT INTO health_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,granularity,physical_start_at,physical_end_at,local_offset_start_minutes,local_offset_end_minutes,civil_date,captured_at,ingested_at,deleted,quality_flags_json,payload_digest) VALUES('obs',?,'google_health','google_wearables','device','Google Health','passive','steps.count','interval','daily','external',0,'steps','sum',10,'count','interval',1,2,0,0,'1970-01-01',2,2,false,'[]','digest')").bind(uid).run();
    await db.prepare("INSERT INTO google_health_sync_checkpoints(firebase_uid,data_type,scan_id,window_start_at,window_end_at,page_token,status,consecutive_failures,updated_at) VALUES(?,'steps','old-scan',1,2,'old-token','idle',0,2)").bind(uid).run();
    await db.prepare("INSERT INTO google_health_sync_seen(firebase_uid,data_type,scan_id,external_id,provider_field) VALUES(?,'steps','old-scan','external','steps.count')").bind(uid).run();
    __setGoogleHealthFetchForTests(googleFetch({ revokeStatus: 503 }).fetch);
    const response = await authenticatedRequest("/v1/integrations/google-health?deleteImportedData=true", { method: "DELETE" });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "revocation_pending", deletedImportedData: true, googleRevocationConfirmed: false });
    expect((await db.prepare("SELECT count(*) AS count FROM health_observations WHERE firebase_uid = ?").bind(uid).first<{ count: number }>())?.count).toBe(0);
    expect((await db.prepare("SELECT status FROM google_health_connections WHERE firebase_uid = ?").bind(uid).first<{ status: string }>())?.status).toBe("revocation_pending");
    expect(await db.prepare("SELECT firebase_uid FROM google_health_sync_checkpoints WHERE firebase_uid = ?").bind(uid).first()).toBeNull();
    expect(await db.prepare("SELECT firebase_uid FROM google_health_sync_seen WHERE firebase_uid = ?").bind(uid).first()).toBeNull();
    __setGoogleHealthFetchForTests(googleFetch().fetch);
    await retryPendingGoogleHealthRevocations(env as any);
    expect(await db.prepare("SELECT status FROM google_health_connections WHERE firebase_uid = ?").bind(uid).first()).toBeNull();
  });

  it("deletes orphaned Google observations even when no credential row exists", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare("INSERT INTO users(firebase_uid, created_at) VALUES(?, ?)").bind(uid, Date.now()).run();
    await db.prepare("INSERT INTO health_observations(id,firebase_uid,provider,source_family,source_origin_id,source_app,recording_method,provider_field,measurement_protocol,physiological_context,external_id,revision,metric,statistic,value,unit,granularity,physical_start_at,physical_end_at,local_offset_start_minutes,local_offset_end_minutes,civil_date,captured_at,ingested_at,deleted,quality_flags_json,payload_digest) VALUES('orphan-obs',?,'google_health','google_wearables','device','Google Health','passive','steps.count','interval','daily','external',0,'steps','sum',10,'count','interval',1,2,0,0,'1970-01-01',2,2,false,'[]','digest')").bind(uid).run();

    const response = await authenticatedRequest(
      "/v1/integrations/google-health?deleteImportedData=true",
      { method: "DELETE" }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "disconnected",
      deletedImportedData: true,
      googleRevocationConfirmed: true,
    });
    expect((await db.prepare("SELECT count(*) AS count FROM health_observations WHERE firebase_uid = ? AND provider = 'google_health'")
      .bind(uid).first<{ count: number }>())?.count).toBe(0);
  });

  it("uses an exact CORS allowlist without credentialed wildcard behavior", async () => {
    const allowed = await app.fetch(new Request("https://bite.test/", { headers: { Origin: "https://app.bite.test" } }), env as unknown as Record<string, unknown>);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.bite.test");
    expect(allowed.headers.get("access-control-allow-credentials")).toBeNull();
    for (const origin of ["https://evil.test", "https://app.bite.test.evil.test", "null"]) {
      const response = await app.fetch(new Request("https://bite.test/", { headers: { Origin: origin } }), env as unknown as Record<string, unknown>);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
