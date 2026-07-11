import { Hono, type Context } from "hono";
import type { AppBindings } from "../types";
import { downloadArchiveEntry } from "../privacy/archive";
import { idempotencyKeyHash, subjectDigest } from "../privacy/subject";
import { runPrivacyJobStep } from "../privacy/runner";
import { logOperationalError } from "../observability";

const router = new Hono<AppBindings>();
const RECENT_AUTH_SECONDS = 5 * 60;

interface JobRow {
  id: string;
  kind: string;
  status: string;
  stage: string;
  requested_at: number;
  started_at: number | null;
  completed_at: number | null;
  error_code: string | null;
  archive_expires_at: number | null;
  result_json: string | null;
}

function readIdempotencyKey(header: string | undefined): string | null {
  const value = header?.trim();
  if (!value || value.length < 8 || value.length > 200) return null;
  return value;
}

function kick(c: Context<AppBindings>, jobId: string): void {
  try {
    c.executionCtx.waitUntil(runPrivacyJobStep(c.env, jobId));
  } catch {
    // Some local test contexts have no ExecutionContext. The next status poll
    // or cron sweep will resume the durable job.
  }
}

function publicJob(row: JobRow) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    stage: row.stage,
    requestedAt: row.requested_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    errorCode: row.error_code,
    archiveExpiresAt: row.archive_expires_at,
    result: row.result_json ? JSON.parse(row.result_json) : null,
  };
}

async function ownerDigest(c: Context<AppBindings>) {
  const uid = c.get("uid");
  if (!uid) throw new Error("unauthorized");
  return { uid, digest: await subjectDigest(uid, c.env.PRIVACY_SUBJECT_HMAC_KEY) };
}

async function findOwnedJob(
  env: AppBindings["Bindings"],
  id: string,
  uid: string,
  digest: string,
  kind: "export" | "deletion"
): Promise<JobRow | null> {
  return env.DB.prepare(`
    SELECT id, kind, status, stage, requested_at, started_at, completed_at,
           error_code, archive_expires_at, result_json
      FROM privacy_jobs
     WHERE id = ?1 AND kind = ?2
       AND (firebase_uid = ?3 OR subject_digest = ?4)
     LIMIT 1
  `).bind(id, kind, uid, digest).first<JobRow>();
}

router.post("/privacy/exports", async (c) => {
  const owner = await ownerDigest(c);
  await c.env.DB.prepare(`
    INSERT INTO users(firebase_uid, email, created_at) VALUES (?1, ?2, ?3)
    ON CONFLICT(firebase_uid) DO NOTHING
  `).bind(owner.uid, c.get("email") ?? null, Date.now()).run();
  const key = readIdempotencyKey(c.req.header("Idempotency-Key"));
  if (!key) return c.json({ error: "idempotency_key_required" }, 400);
  const keyHash = await idempotencyKeyHash(key, c.env.PRIVACY_SUBJECT_HMAC_KEY);
  const id = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(`
    INSERT INTO privacy_jobs (
      id, firebase_uid, subject_digest, kind, status, stage,
      idempotency_key_hash, requested_at, attempt_count, empty_sweep_count
    ) VALUES (?1, ?2, ?3, 'export', 'queued', 'capture', ?4, ?5, 0, 0)
    ON CONFLICT(subject_digest, kind, idempotency_key_hash) DO NOTHING
  `).bind(id, owner.uid, owner.digest, keyHash, now).run();
  const job = await c.env.DB.prepare(`
    SELECT id, kind, status, stage, requested_at, started_at, completed_at,
           error_code, archive_expires_at, result_json
      FROM privacy_jobs
     WHERE subject_digest = ?1 AND kind = 'export' AND idempotency_key_hash = ?2
     LIMIT 1
  `).bind(owner.digest, keyHash).first<JobRow>();
  if (!job) return c.json({ error: "privacy_job_create_failed" }, 500);
  kick(c, job.id);
  return c.json(publicJob(job), 202);
});

router.get("/privacy/exports/:id", async (c) => {
  const owner = await ownerDigest(c);
  const job = await findOwnedJob(c.env, c.req.param("id"), owner.uid, owner.digest, "export");
  if (!job) return c.json({ error: "not_found" }, 404);
  if (["queued", "running", "retry"].includes(job.status)) kick(c, job.id);
  return c.json(publicJob(job));
});

router.get("/privacy/exports/:id/manifest", async (c) => {
  const owner = await ownerDigest(c);
  const job = await findOwnedJob(c.env, c.req.param("id"), owner.uid, owner.digest, "export");
  if (!job || job.status !== "completed") return c.json({ error: "not_found" }, 404);
  const entry = await c.env.DB.prepare(`
    SELECT id FROM privacy_archive_entries
     WHERE job_id = ?1 AND firebase_uid = ?2 AND kind = 'manifest' LIMIT 1
  `).bind(job.id, owner.uid).first<{ id: string }>();
  if (!entry) return c.json({ error: "not_found" }, 404);
  return await downloadArchiveEntry(c.env, owner.uid, job.id, entry.id)
    ?? c.json({ error: "not_found" }, 404);
});

router.get("/privacy/exports/:id/entries/:entryId", async (c) => {
  const owner = await ownerDigest(c);
  const job = await findOwnedJob(c.env, c.req.param("id"), owner.uid, owner.digest, "export");
  if (!job || job.status !== "completed") return c.json({ error: "not_found" }, 404);
  return await downloadArchiveEntry(
    c.env, owner.uid, job.id, c.req.param("entryId")
  ) ?? c.json({ error: "not_found" }, 404);
});

router.delete("/privacy/exports/:id", async (c) => {
  const owner = await ownerDigest(c);
  const job = await findOwnedJob(c.env, c.req.param("id"), owner.uid, owner.digest, "export");
  if (!job) return c.json({ error: "not_found" }, 404);
  if (!["completed", "failed", "cancelled"].includes(job.status)) {
    return c.json({ error: "privacy_export_still_running" }, 409);
  }
  const prefix = `privacy-exports/${owner.uid}/${job.id}/`;
  while (true) {
    const listed = await c.env.FILES.list({ prefix, limit: 1000 });
    if (!listed.objects.length) break;
    await c.env.FILES.delete(listed.objects.map((object) => object.key));
  }
  await c.env.DB.prepare("DELETE FROM privacy_archive_entries WHERE job_id = ?1 AND firebase_uid = ?2")
    .bind(job.id, owner.uid).run();
  await c.env.DB.prepare("DELETE FROM privacy_jobs WHERE id = ?1 AND firebase_uid = ?2")
    .bind(job.id, owner.uid).run();
  return c.body(null, 204);
});

router.post("/privacy/account-deletions", async (c) => {
  const owner = await ownerDigest(c);
  if (c.env.LEGACY_FILE_VECTOR_AUDIT_COMPLETE !== "true") {
    return c.json({ error: "legacy_file_vector_audit_required" }, 503);
  }
  const key = readIdempotencyKey(c.req.header("Idempotency-Key"));
  if (!key) return c.json({ error: "idempotency_key_required" }, 400);
  const authTime = c.get("authTime");
  const provider = c.get("authProvider");
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!authTime || nowSeconds - authTime > RECENT_AUTH_SECONDS || authTime > nowSeconds + 30) {
    return c.json({ error: "recent_authentication_required" }, 403);
  }
  if (!provider || provider === "anonymous") {
    return c.json({ error: "account_upgrade_required" }, 403);
  }
  const keyHash = await idempotencyKeyHash(key, c.env.PRIVACY_SUBJECT_HMAC_KEY);
  const id = crypto.randomUUID();
  const now = Date.now();
  try {
    await c.env.DB.prepare(`
      INSERT INTO privacy_jobs (
        id, firebase_uid, subject_digest, kind, status, stage,
        idempotency_key_hash, requested_at, attempt_count, empty_sweep_count
      ) VALUES (?1, ?2, ?3, 'deletion', 'queued', 'fence', ?4, ?5, 0, 0)
      ON CONFLICT(subject_digest, kind, idempotency_key_hash) DO NOTHING
    `).bind(id, owner.uid, owner.digest, keyHash, now).run();
  } catch (error) {
    // A different idempotency key while an active deletion exists resolves to
    // that same durable job rather than creating overlapping erasures.
    logOperationalError("info", "privacy_active_deletion_reused", {}, error);
  }
  const job = await c.env.DB.prepare(`
    SELECT id, kind, status, stage, requested_at, started_at, completed_at,
           error_code, archive_expires_at, result_json
      FROM privacy_jobs
     WHERE firebase_uid = ?1 AND kind = 'deletion'
       AND status IN ('queued', 'running', 'retry')
     ORDER BY requested_at DESC LIMIT 1
  `).bind(owner.uid).first<JobRow>();
  if (!job) return c.json({ error: "privacy_job_create_failed" }, 500);
  kick(c, job.id);
  return c.json(publicJob(job), 202);
});

router.get("/privacy/account-deletions/:id", async (c) => {
  const owner = await ownerDigest(c);
  let job = await findOwnedJob(c.env, c.req.param("id"), owner.uid, owner.digest, "deletion");
  if (!job) return c.json({ error: "not_found" }, 404);
  if (["queued", "running", "retry"].includes(job.status)) {
    await runPrivacyJobStep(c.env, job.id);
    job = await findOwnedJob(c.env, c.req.param("id"), owner.uid, owner.digest, "deletion");
    if (!job) return c.json({ error: "not_found" }, 404);
  }
  return c.json(publicJob(job));
});

export default router;
