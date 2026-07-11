import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { __setTestIdentityDeletion } from "../src/middleware/auth";
import { runDeletionStep } from "../src/privacy/deletion";
import { PRIVACY_TABLE_REGISTRY } from "../src/privacy/table-registry";

const testEnv = env as unknown as { DB: D1Database; FILES: R2Bucket };
const subordinateTables = PRIVACY_TABLE_REGISTRY
  .map((definition) => definition.table)
  .filter((table) => !["users", "privacy_jobs", "vector_index_records"].includes(table));

beforeAll(async () => {
  await testEnv.DB.prepare(
    "CREATE TABLE IF NOT EXISTS users(firebase_uid text PRIMARY KEY NOT NULL, created_at integer NOT NULL)"
  ).run();
  await testEnv.DB.prepare(`CREATE TABLE IF NOT EXISTS privacy_jobs(
    id text PRIMARY KEY NOT NULL, firebase_uid text, subject_digest text NOT NULL,
    kind text NOT NULL, status text NOT NULL, stage text NOT NULL,
    idempotency_key_hash text NOT NULL, cursor_json text, result_json text,
    requested_at integer NOT NULL, attempt_count integer NOT NULL DEFAULT 0,
    empty_sweep_count integer NOT NULL DEFAULT 0, completed_at integer,
    lease_owner text, lease_expires_at integer, heartbeat_at integer,
    next_attempt_at integer, error_code text
  )`).run();
  await testEnv.DB.prepare(`CREATE TABLE IF NOT EXISTS vector_index_records(
    id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, vector_id text NOT NULL,
    namespace text NOT NULL, source_table text, source_id text, created_at integer
  )`).run();
  for (const table of subordinateTables) {
    if (table === "memories") {
      await testEnv.DB.prepare(
        "CREATE TABLE IF NOT EXISTS memories(id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL)"
      ).run();
    } else {
      await testEnv.DB.prepare(
        `CREATE TABLE IF NOT EXISTS ${table}(id text PRIMARY KEY NOT NULL, firebase_uid text)`
      ).run();
    }
  }
  const requiredColumns: Record<string, Array<[string, string]>> = {
    google_health_oauth_attempts: [
      ["status", "text"], ["error_code", "text"], ["completed_at", "integer"],
    ],
    google_health_connections: [
      ["status", "text"], ["revocation_requested_at", "integer"],
      ["token_version", "integer NOT NULL DEFAULT 0"], ["updated_at", "integer"],
    ],
    google_health_sync_checkpoints: [
      ["status", "text"], ["lease_owner", "text"], ["lease_expires_at", "integer"],
      ["next_attempt_at", "integer"], ["next_poll_at", "integer"], ["updated_at", "integer"],
    ],
  };
  for (const [table, columns] of Object.entries(requiredColumns)) {
    const existing = await testEnv.DB.prepare(`PRAGMA table_info(${table})`)
      .all<{ name: string }>();
    const names = new Set((existing.results ?? []).map((column) => column.name));
    for (const [name, type] of columns) {
      if (!names.has(name)) await testEnv.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
    }
  }
});

beforeEach(async () => {
  for (const table of subordinateTables) await testEnv.DB.prepare(`DELETE FROM ${table}`).run();
  await testEnv.DB.prepare("DELETE FROM vector_index_records").run();
  await testEnv.DB.prepare("DELETE FROM privacy_jobs").run();
  await testEnv.DB.prepare("DELETE FROM users").run();
  const listed = await testEnv.FILES.list();
  if (listed.objects.length) await testEnv.FILES.delete(listed.objects.map((item) => item.key));
});

afterEach(() => __setTestIdentityDeletion(null));

describe("resumable account deletion", () => {
  it("cancels idle exports and waits for an already-running export lease", async () => {
    const uid = "delete-export-fence";
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO privacy_jobs(
        id, firebase_uid, subject_digest, kind, status, stage,
        idempotency_key_hash, requested_at, lease_owner, lease_expires_at
      ) VALUES ('delete-fence', ?1, 'delete-digest', 'deletion', 'running', 'fence',
        'delete-key', 1, 'delete-lease', ?2)`).bind(uid, Date.now() + 600_000),
      testEnv.DB.prepare(`INSERT INTO privacy_jobs(
        id, firebase_uid, subject_digest, kind, status, stage,
        idempotency_key_hash, requested_at
      ) VALUES ('queued-export', ?1, 'queued-digest', 'export', 'queued', 'capture',
        'queued-key', 1)`).bind(uid),
      testEnv.DB.prepare(`INSERT INTO privacy_jobs(
        id, firebase_uid, subject_digest, kind, status, stage,
        idempotency_key_hash, requested_at, lease_owner, lease_expires_at
      ) VALUES ('running-export', ?1, 'running-digest', 'export', 'running', 'capture',
        'running-key', 1, 'export-lease', ?2)`).bind(uid, Date.now() + 600_000),
    ]);
    const runtimeEnv = {
      ...(env as unknown as Record<string, unknown>), DB: testEnv.DB, FILES: testEnv.FILES,
    };
    let deletion = await testEnv.DB.prepare("SELECT * FROM privacy_jobs WHERE id = 'delete-fence'")
      .first<Record<string, unknown>>();
    expect(await runDeletionStep(runtimeEnv as never, deletion as never, "delete-lease")).toBe(false);
    expect((await testEnv.DB.prepare(
      "SELECT status FROM privacy_jobs WHERE id = 'queued-export'"
    ).first<{ status: string }>())?.status).toBe("cancelled");
    expect((await testEnv.DB.prepare(
      "SELECT stage FROM privacy_jobs WHERE id = 'delete-fence'"
    ).first<{ stage: string }>())?.stage).toBe("fence");

    await testEnv.DB.prepare(`UPDATE privacy_jobs
      SET status = 'retry', lease_owner = NULL, lease_expires_at = NULL
      WHERE id = 'running-export'`).run();
    deletion = await testEnv.DB.prepare("SELECT * FROM privacy_jobs WHERE id = 'delete-fence'")
      .first<Record<string, unknown>>();
    expect(await runDeletionStep(runtimeEnv as never, deletion as never, "delete-lease")).toBe(false);
    expect((await testEnv.DB.prepare(
      "SELECT status FROM privacy_jobs WHERE id = 'running-export'"
    ).first<{ status: string }>())?.status).toBe("cancelled");
    expect((await testEnv.DB.prepare(
      "SELECT stage FROM privacy_jobs WHERE id = 'delete-fence'"
    ).first<{ stage: string }>())?.stage).toBe("google_revoke");
  });

  it("deletes only the subject across D1, R2, vectors and Firebase after two empty sweeps", async () => {
    const a = "delete-user-a";
    const b = "delete-user-b";
    await testEnv.DB.batch([
      testEnv.DB.prepare("INSERT INTO users(firebase_uid, created_at) VALUES (?1, 1)").bind(a),
      testEnv.DB.prepare("INSERT INTO users(firebase_uid, created_at) VALUES (?1, 1)").bind(b),
    ]);
    for (const table of subordinateTables) {
      await testEnv.DB.batch([
        testEnv.DB.prepare(`INSERT INTO ${table}(id, firebase_uid) VALUES (?1, ?2)`).bind(`${table}-a`, a),
        testEnv.DB.prepare(`INSERT INTO ${table}(id, firebase_uid) VALUES (?1, ?2)`).bind(`${table}-b`, b),
      ]);
    }
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO vector_index_records(
        id, firebase_uid, vector_id, namespace, source_table, source_id, created_at
      ) VALUES ('vector-a', ?1, 'memory-a', 'memories', 'memories', 'memory-a', 1)`).bind(a),
      testEnv.DB.prepare(`INSERT INTO vector_index_records(
        id, firebase_uid, vector_id, namespace, source_table, source_id, created_at
      ) VALUES ('vector-b', ?1, 'memory-b', 'memories', 'memories', 'memory-b', 1)`).bind(b),
      testEnv.DB.prepare(`INSERT INTO privacy_jobs(
        id, firebase_uid, subject_digest, kind, status, stage,
        idempotency_key_hash, requested_at, empty_sweep_count
        , lease_owner, lease_expires_at
      ) VALUES ('job-a', ?1, 'digest-a', 'deletion', 'running', 'vectorize', 'key-a', 1, 0, 'lease-a', ?2)`).bind(a, Date.now() + 600_000),
      testEnv.DB.prepare(`INSERT INTO privacy_jobs(
        id, firebase_uid, subject_digest, kind, status, stage,
        idempotency_key_hash, requested_at, empty_sweep_count
      ) VALUES ('job-b', ?1, 'digest-b', 'export', 'completed', 'complete', 'key-b', 1, 0)`).bind(b),
    ]);
    await testEnv.FILES.put(`users/${a}/orphan`, "a");
    await testEnv.FILES.put(`users/${b}/keep`, "b");

    const deletedMemoryVectors: string[] = [];
    const deletedFileVectors: string[] = [];
    const deletedFirebase: string[] = [];
    __setTestIdentityDeletion(async (uid) => { deletedFirebase.push(uid); });
    const runtimeEnv = {
      ...(env as unknown as Record<string, unknown>),
      DB: testEnv.DB,
      FILES: testEnv.FILES,
      VECTOR_INDEX_MEMORIES: {
        deleteByIds: async (ids: string[]) => { deletedMemoryVectors.push(...ids); },
      },
      VECTOR_INDEX_FILES: {
        deleteByIds: async (ids: string[]) => { deletedFileVectors.push(...ids); },
      },
      LEGACY_FILE_VECTOR_AUDIT_COMPLETE: "true",
    };

    let injectedLateWrite = false;
    for (let step = 0; step < 240; step++) {
      const job = await testEnv.DB.prepare("SELECT * FROM privacy_jobs WHERE id = 'job-a'")
        .first<Record<string, unknown>>();
      expect(job).not.toBeNull();
      if (job?.stage === "identity" && !injectedLateWrite) {
        const table = subordinateTables.find((candidate) => candidate !== "memories")!;
        await testEnv.DB.prepare(`INSERT INTO ${table}(id, firebase_uid) VALUES ('late-a', ?1)`)
          .bind(a).run();
        injectedLateWrite = true;
      }
      if (await runDeletionStep(runtimeEnv as never, job as never, "lease-a")) break;
      if (step === 239) throw new Error("deletion did not converge");
    }

    expect(deletedMemoryVectors).toContain("memory-a");
    expect(deletedMemoryVectors).not.toContain("memory-b");
    expect(deletedFileVectors).toEqual([]);
    expect(deletedFirebase).toEqual([a]);
    expect(injectedLateWrite).toBe(true);
    expect((await testEnv.FILES.list({ prefix: `users/${a}/` })).objects).toHaveLength(0);
    expect((await testEnv.FILES.list({ prefix: `users/${b}/` })).objects).toHaveLength(1);
    expect(await testEnv.DB.prepare("SELECT 1 FROM users WHERE firebase_uid = ?1").bind(a).first()).toBeNull();
    expect(await testEnv.DB.prepare("SELECT 1 FROM users WHERE firebase_uid = ?1").bind(b).first()).not.toBeNull();
    for (const table of subordinateTables) {
      expect(await testEnv.DB.prepare(`SELECT 1 FROM ${table} WHERE firebase_uid = ?1`).bind(a).first()).toBeNull();
      expect(await testEnv.DB.prepare(`SELECT 1 FROM ${table} WHERE firebase_uid = ?1`).bind(b).first()).not.toBeNull();
    }
    const receipt = await testEnv.DB.prepare(
      "SELECT firebase_uid, status, stage, empty_sweep_count FROM privacy_jobs WHERE id = 'job-a'"
    ).first<{ firebase_uid: string | null; status: string; stage: string; empty_sweep_count: number }>();
    expect(receipt).toEqual({ firebase_uid: null, status: "completed", stage: "complete", empty_sweep_count: 1 });
  });
});
