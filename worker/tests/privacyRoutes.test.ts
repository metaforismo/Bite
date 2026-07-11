import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";
import { idempotencyKeyHash, subjectDigest } from "../src/privacy/subject";

const testEnv = env as unknown as { DB: D1Database };
const nowSeconds = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      firebase_uid text PRIMARY KEY NOT NULL,
      email text, display_name text, created_at integer NOT NULL,
      profile_json text, profile_updated_at integer
    )`,
    `CREATE TABLE IF NOT EXISTS privacy_jobs (
      id text PRIMARY KEY NOT NULL, firebase_uid text, subject_digest text NOT NULL,
      kind text NOT NULL, status text NOT NULL, stage text NOT NULL,
      idempotency_key_hash text NOT NULL, cursor_json text, result_json text,
      archive_manifest_r2_key text, archive_expires_at integer,
      attempt_count integer NOT NULL DEFAULT 0, requested_at integer NOT NULL,
      started_at integer, heartbeat_at integer, lease_owner text,
      lease_expires_at integer, next_attempt_at integer,
      empty_sweep_count integer NOT NULL DEFAULT 0, completed_at integer, error_code text
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS privacy_job_idempotency_unique_idx
      ON privacy_jobs(subject_digest, kind, idempotency_key_hash)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS privacy_one_active_deletion_idx
      ON privacy_jobs(firebase_uid)
      WHERE kind = 'deletion' AND status IN ('queued', 'running', 'retry')`,
    `CREATE TABLE IF NOT EXISTS privacy_archive_entries (
      id text PRIMARY KEY NOT NULL, job_id text NOT NULL, firebase_uid text NOT NULL,
      kind text NOT NULL, logical_name text NOT NULL, source_ref text, r2_key text NOT NULL,
      sha256 text NOT NULL, size_bytes integer NOT NULL, row_count integer, created_at integer NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS request_log (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text,
      path text NOT NULL, method text NOT NULL, status integer NOT NULL,
      latency_ms integer NOT NULL, created_at integer NOT NULL
    )`,
  ];
  for (const statement of statements) await testEnv.DB.prepare(statement).run();
});

beforeEach(async () => {
  await testEnv.DB.batch([
    testEnv.DB.prepare("DELETE FROM privacy_archive_entries"),
    testEnv.DB.prepare("DELETE FROM privacy_jobs"),
    testEnv.DB.prepare("DELETE FROM users"),
  ]);
  await testEnv.DB.prepare("INSERT INTO users(firebase_uid, created_at) VALUES (?1, ?2)")
    .bind("privacy-user-a", Date.now()).run();
  __setTestVerifier(async () => ({
    uid: "privacy-user-a",
    email: "a@example.com",
    auth_time: nowSeconds(),
    firebase: { sign_in_provider: "password" },
  }));
});

afterEach(() => __setTestVerifier(null));

function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer test-token");
  return app.fetch(new Request(`https://bite.test${path}`, { ...init, headers }), env as never);
}

describe("privacy job contracts", () => {
  it("requires an idempotency key and reuses the same export job", async () => {
    expect((await request("/v1/privacy/exports", { method: "POST" })).status).toBe(400);
    const headers = { "Idempotency-Key": "export-key-12345" };
    const first = await request("/v1/privacy/exports", { method: "POST", headers });
    const second = await request("/v1/privacy/exports", { method: "POST", headers });
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const a = await first.json() as { id: string };
    const b = await second.json() as { id: string };
    expect(a.id).toBe(b.id);
  });

  it("requires recent non-anonymous authentication for deletion", async () => {
    __setTestVerifier(async () => ({
      uid: "privacy-user-a", auth_time: nowSeconds() - 600,
      firebase: { sign_in_provider: "password" },
    }));
    const stale = await request("/v1/privacy/account-deletions", {
      method: "POST", headers: { "Idempotency-Key": "delete-key-stale" },
    });
    expect(stale.status).toBe(403);
    expect(await stale.json()).toEqual({ error: "recent_authentication_required" });
  });

  it("installs an account-wide barrier and isolates job ownership", async () => {
    const created = await request("/v1/privacy/account-deletions", {
      method: "POST", headers: { "Idempotency-Key": "delete-key-12345" },
    });
    expect(created.status).toBe(202);
    const job = await created.json() as { id: string };
    expect((await request("/v1/health")).status).toBe(409);

    __setTestVerifier(async () => ({
      uid: "privacy-user-b", auth_time: nowSeconds(),
      firebase: { sign_in_provider: "password" },
    }));
    const other = await request(`/v1/privacy/account-deletions/${job.id}`);
    expect(other.status).toBe(404);
  });

  it("uses keyed non-reversible digests for subjects and idempotency keys", async () => {
    const secret = "privacy-test-secret-at-least-thirty-two-bytes";
    const subject = await subjectDigest("user-a", secret);
    const key = await idempotencyKeyHash("same-input", secret);
    expect(subject).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(subject).not.toBe(key);
    expect(subject).not.toContain("user-a");
  });

  it("refuses to delete an export while its runner may still write", async () => {
    const digest = await subjectDigest(
      "privacy-user-a",
      "test-privacy-subject-hmac-key-32-bytes-minimum"
    );
    await testEnv.DB.prepare(`INSERT INTO privacy_jobs(
      id, firebase_uid, subject_digest, kind, status, stage,
      idempotency_key_hash, requested_at
    ) VALUES ('active-export', 'privacy-user-a', ?1, 'export', 'queued', 'capture', 'active-key', ?2)`)
      .bind(digest, Date.now()).run();
    const response = await request("/v1/privacy/exports/active-export", { method: "DELETE" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "privacy_export_still_running" });
  });
});
