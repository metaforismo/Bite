import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { downloadArchiveEntry, runArchiveStep } from "../src/privacy/archive";
import { PRIVACY_TABLE_REGISTRY } from "../src/privacy/table-registry";

const testEnv = env as unknown as {
  DB: D1Database;
  FILES: R2Bucket;
  FILE_ENCRYPTION_MASTER_KEY: string;
};

beforeAll(async () => {
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text,
      created_at integer NOT NULL, profile_json text, profile_updated_at integer
    )`,
    `CREATE TABLE IF NOT EXISTS files (
      id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, r2_key text NOT NULL,
      mime_type text NOT NULL, size_bytes integer NOT NULL, uploaded_at integer NOT NULL,
      upload_state text NOT NULL DEFAULT 'stored'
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
    `CREATE TABLE IF NOT EXISTS privacy_archive_entries (
      id text PRIMARY KEY NOT NULL, job_id text NOT NULL, firebase_uid text NOT NULL,
      kind text NOT NULL, logical_name text NOT NULL, source_ref text, r2_key text NOT NULL,
      sha256 text NOT NULL, size_bytes integer NOT NULL, row_count integer, created_at integer NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS privacy_archive_entry_name_unique_idx
      ON privacy_archive_entries(job_id, logical_name)`,
  ];
  for (const statement of statements) await testEnv.DB.prepare(statement).run();
});

beforeEach(async () => {
  await testEnv.DB.batch([
    testEnv.DB.prepare("DELETE FROM privacy_archive_entries"),
    testEnv.DB.prepare("DELETE FROM privacy_jobs"),
    testEnv.DB.prepare("DELETE FROM files"),
    testEnv.DB.prepare("DELETE FROM users"),
  ]);
  const listed = await testEnv.FILES.list();
  if (listed.objects.length) await testEnv.FILES.delete(listed.objects.map((item) => item.key));
});

describe("privacy archive", () => {
  it("encrypts captured rows, publishes a checksum manifest, and downloads verified plaintext", async () => {
    const uid = "archive-user-a";
    const jobId = crypto.randomUUID();
    await testEnv.DB.prepare(
      "INSERT INTO users(firebase_uid, email, created_at) VALUES (?1, ?2, ?3)"
    ).bind(uid, "archive@example.com", 123).run();
    const userIndex = PRIVACY_TABLE_REGISTRY
      .filter((entry) => entry.exportPolicy === "include")
      .findIndex((entry) => entry.table === "users");
    await testEnv.DB.prepare(`
      INSERT INTO privacy_jobs (
        id, firebase_uid, subject_digest, kind, status, stage,
        idempotency_key_hash, cursor_json, requested_at
        , lease_owner, lease_expires_at
      ) VALUES (?1, ?2, 'digest', 'export', 'running', 'capture', 'key', ?3, ?4, 'lease-a', ?5)
    `).bind(jobId, uid, JSON.stringify({
      tableIndex: userIndex, lastRowid: 0, chunkIndex: 0, fileLastRowid: 0,
    }), Date.now(), Date.now() + 600_000).run();

    for (let step = 0; step < 5; step++) {
      const job = await testEnv.DB.prepare(
        "SELECT id, firebase_uid, cursor_json, requested_at FROM privacy_jobs WHERE id = ?1"
      ).bind(jobId).first<{
        id: string; firebase_uid: string; cursor_json: string | null; requested_at: number;
      }>();
      expect(job).not.toBeNull();
      if (await runArchiveStep(testEnv as never, job!, "lease-a")) break;
    }

    const rows = await testEnv.DB.prepare(
      "SELECT id, kind, logical_name, r2_key FROM privacy_archive_entries WHERE job_id = ?1 ORDER BY kind"
    ).bind(jobId).all<{ id: string; kind: string; logical_name: string; r2_key: string }>();
    expect(rows.results).toHaveLength(2);
    const dataEntry = rows.results.find((entry) => entry.kind === "d1_table")!;
    const stored = await testEnv.FILES.get(dataEntry.r2_key);
    const ciphertext = new TextDecoder().decode(await stored!.arrayBuffer());
    expect(ciphertext).not.toContain("archive@example.com");

    const response = await downloadArchiveEntry(
      testEnv as never, uid, jobId, dataEntry.id
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(response?.headers.get("X-Bite-SHA256")).toMatch(/^[0-9a-f]{64}$/);
    expect(await response!.text()).toContain("archive@example.com");

    const job = await testEnv.DB.prepare(
      "SELECT status, archive_expires_at FROM privacy_jobs WHERE id = ?1"
    ).bind(jobId).first<{ status: string; archive_expires_at: number | null }>();
    expect(job?.status).toBe("completed");
    expect(job?.archive_expires_at).toBeGreaterThan(Date.now());
  });

  it("does not let a stale lease advance the durable cursor", async () => {
    const uid = "archive-lease-user";
    const jobId = crypto.randomUUID();
    await testEnv.DB.prepare(
      "INSERT INTO users(firebase_uid, email, created_at) VALUES (?1, 'lease@example.com', 1)"
    ).bind(uid).run();
    const userIndex = PRIVACY_TABLE_REGISTRY
      .filter((entry) => entry.exportPolicy === "include")
      .findIndex((entry) => entry.table === "users");
    const initial = JSON.stringify({
      tableIndex: userIndex, lastRowid: 0, chunkIndex: 0, fileLastRowid: 0,
    });
    await testEnv.DB.prepare(`INSERT INTO privacy_jobs(
      id, firebase_uid, subject_digest, kind, status, stage,
      idempotency_key_hash, cursor_json, requested_at, lease_owner, lease_expires_at
    ) VALUES (?1, ?2, 'digest', 'export', 'running', 'capture', 'key', ?3, 1, 'winner', ?4)`)
      .bind(jobId, uid, initial, Date.now() + 600_000).run();
    const job = await testEnv.DB.prepare(
      "SELECT id, firebase_uid, cursor_json, requested_at FROM privacy_jobs WHERE id = ?1"
    ).bind(jobId).first<{
      id: string; firebase_uid: string; cursor_json: string | null; requested_at: number;
    }>();
    await expect(runArchiveStep(testEnv as never, job!, "stale")).rejects.toThrow(
      "privacy_job_lease_lost"
    );
    const after = await testEnv.DB.prepare(
      "SELECT cursor_json FROM privacy_jobs WHERE id = ?1"
    ).bind(jobId).first<{ cursor_json: string }>();
    expect(after?.cursor_json).toBe(initial);
    expect((await testEnv.FILES.list({ prefix: `privacy-exports/${uid}/${jobId}/` })).objects)
      .toHaveLength(0);
    expect(await testEnv.DB.prepare(
      "SELECT 1 FROM privacy_archive_entries WHERE job_id = ?1"
    ).bind(jobId).first()).toBeNull();

    await expect(runArchiveStep(testEnv as never, job!, "winner")).resolves.toBe(false);
    const winnerEntry = await testEnv.DB.prepare(`
      SELECT id, r2_key FROM privacy_archive_entries
       WHERE job_id = ?1 AND kind = 'd1_table' LIMIT 1
    `).bind(jobId).first<{ id: string; r2_key: string }>();
    expect(winnerEntry).not.toBeNull();
    expect(winnerEntry?.r2_key).toContain("/attempts/winner/");
    const winnerDownload = await downloadArchiveEntry(testEnv as never, uid, jobId, winnerEntry!.id);
    expect(winnerDownload?.headers.get("X-Bite-SHA256")).toMatch(/^[0-9a-f]{64}$/);
    expect(await winnerDownload!.text()).toContain("lease@example.com");
  });

  it("removes a paused attempt object when deletion starts before registration", async () => {
    const uid = "archive-delete-race";
    const jobId = crypto.randomUUID();
    await testEnv.DB.prepare(
      "INSERT INTO users(firebase_uid, email, created_at) VALUES (?1, 'race@example.com', 1)"
    ).bind(uid).run();
    const userIndex = PRIVACY_TABLE_REGISTRY
      .filter((entry) => entry.exportPolicy === "include")
      .findIndex((entry) => entry.table === "users");
    await testEnv.DB.prepare(`INSERT INTO privacy_jobs(
      id, firebase_uid, subject_digest, kind, status, stage,
      idempotency_key_hash, cursor_json, requested_at, lease_owner, lease_expires_at
    ) VALUES (?1, ?2, 'export-digest', 'export', 'running', 'capture', 'export-key', ?3, 1, 'export-lease', ?4)`)
      .bind(jobId, uid, JSON.stringify({
        tableIndex: userIndex, lastRowid: 0, chunkIndex: 0, fileLastRowid: 0,
      }), Date.now() + 600_000).run();
    const job = await testEnv.DB.prepare(
      "SELECT id, firebase_uid, cursor_json, requested_at FROM privacy_jobs WHERE id = ?1"
    ).bind(jobId).first<{
      id: string; firebase_uid: string; cursor_json: string | null; requested_at: number;
    }>();

    let releasePut!: () => void;
    const putPaused = new Promise<void>((resolve) => { releasePut = resolve; });
    let sawPut!: () => void;
    const putStarted = new Promise<void>((resolve) => { sawPut = resolve; });
    const pausedFiles = {
      get: testEnv.FILES.get.bind(testEnv.FILES),
      list: testEnv.FILES.list.bind(testEnv.FILES),
      delete: testEnv.FILES.delete.bind(testEnv.FILES),
      put: async (...args: Parameters<R2Bucket["put"]>) => {
          const result = await testEnv.FILES.put(...args);
          sawPut();
          await putPaused;
          return result;
      },
    };
    const running = runArchiveStep(
      { ...(testEnv as object), FILES: pausedFiles } as never,
      job!,
      "export-lease"
    );
    await putStarted;
    await testEnv.DB.prepare(`INSERT INTO privacy_jobs(
      id, firebase_uid, subject_digest, kind, status, stage,
      idempotency_key_hash, requested_at, lease_owner, lease_expires_at
    ) VALUES ('deletion-race', ?1, 'deletion-digest', 'deletion', 'running', 'fence',
      'deletion-key', 2, 'deletion-lease', ?2)`)
      .bind(uid, Date.now() + 600_000).run();
    releasePut();

    await expect(running).rejects.toThrow("privacy_job_lease_lost");
    expect(await testEnv.DB.prepare(
      "SELECT 1 FROM privacy_archive_entries WHERE job_id = ?1"
    ).bind(jobId).first()).toBeNull();
    expect((await testEnv.FILES.list({ prefix: `privacy-exports/${uid}/${jobId}/` })).objects)
      .toHaveLength(0);
  });
});
