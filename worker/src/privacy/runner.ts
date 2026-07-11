import type { Env } from "../types";
import { runArchiveStep } from "./archive";
import { runDeletionStep } from "./deletion";
import { logOperationalError } from "../observability";

const LEASE_MS = 10 * 60_000;
const MAX_ATTEMPTS = 100;

export interface PrivacyJobRuntimeRow {
  id: string;
  firebase_uid: string | null;
  subject_digest: string;
  kind: "export" | "deletion";
  status: string;
  stage: string;
  cursor_json: string | null;
  result_json: string | null;
  requested_at: number;
  attempt_count: number;
  empty_sweep_count: number;
}

function publicError(error: unknown): string {
  const message = error instanceof Error ? error.message : "unknown";
  const allowed = new Set([
    "privacy_export_source_file_missing",
    "privacy_export_source_file_metadata_invalid",
    "privacy_archive_integrity_failed",
    "privacy_deletion_subject_missing",
    "legacy_file_vector_audit_required",
  ]);
  return allowed.has(message) ? message : "privacy_operation_failed";
}

export async function runPrivacyJobStep(env: Env, jobId: string): Promise<void> {
  const leaseOwner = crypto.randomUUID();
  const now = Date.now();
  const claimed = await env.DB.prepare(`
    UPDATE privacy_jobs
       SET status = 'running', lease_owner = ?2, lease_expires_at = ?3,
           heartbeat_at = ?4, started_at = COALESCE(started_at, ?4),
           error_code = NULL
     WHERE id = ?1
       AND status IN ('queued', 'running', 'retry')
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?4)
       AND (lease_expires_at IS NULL OR lease_expires_at < ?4)
    RETURNING *
  `).bind(jobId, leaseOwner, now + LEASE_MS, now).first<PrivacyJobRuntimeRow>();
  if (!claimed || !claimed.firebase_uid) return;

  try {
    const renewed = await env.DB.prepare(`
      UPDATE privacy_jobs SET lease_expires_at = ?3, heartbeat_at = ?4
       WHERE id = ?1 AND lease_owner = ?2
    `).bind(jobId, leaseOwner, Date.now() + LEASE_MS, Date.now()).run();
    if ((renewed.meta.changes ?? 0) !== 1) throw new Error("privacy_job_lease_lost");
    if (claimed.kind === "export") {
      await runArchiveStep(
        env,
        claimed as PrivacyJobRuntimeRow & { firebase_uid: string },
        leaseOwner
      );
    } else {
      await runDeletionStep(
        env,
        claimed as PrivacyJobRuntimeRow & { firebase_uid: string },
        leaseOwner
      );
    }
    await env.DB.prepare(`
      UPDATE privacy_jobs
         SET lease_owner = NULL, lease_expires_at = NULL,
             status = CASE WHEN status = 'completed' THEN status ELSE 'queued' END,
             attempt_count = 0, next_attempt_at = NULL, error_code = NULL
       WHERE id = ?1 AND lease_owner = ?2
    `).bind(jobId, leaseOwner).run();
  } catch (error) {
    logOperationalError("error", "privacy_job_step_failed", { stage: claimed.stage }, error);
    const failures = claimed.attempt_count + 1;
    const terminal = failures >= MAX_ATTEMPTS;
    const delay = Math.min(60 * 60_000, 1_000 * 2 ** Math.min(10, claimed.attempt_count));
    await env.DB.prepare(`
      UPDATE privacy_jobs
         SET status = ?3, error_code = ?4, next_attempt_at = ?5,
             attempt_count = ?7,
             lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = ?6
       WHERE id = ?1 AND lease_owner = ?2
    `).bind(
      jobId, leaseOwner, terminal ? "failed" : "retry", publicError(error),
      terminal ? null : Date.now() + delay, Date.now(), failures
    ).run();
  }
}

/** Bounded cron sweep. Each job advances by at most one table/file/deletion
 * unit, so a large account cannot monopolize a Worker invocation. */
export async function runDuePrivacyJobs(env: Env): Promise<void> {
  const due = await env.DB.prepare(`
    SELECT id FROM privacy_jobs
     WHERE status IN ('queued', 'running', 'retry')
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?1)
       AND (lease_expires_at IS NULL OR lease_expires_at < ?1)
     ORDER BY requested_at LIMIT 20
  `).bind(Date.now()).all<{ id: string }>();
  for (const row of due.results ?? []) await runPrivacyJobStep(env, row.id);
}

export async function cleanupExpiredPrivacyExports(env: Env, now = Date.now()): Promise<void> {
  const jobs = await env.DB.prepare(`
    SELECT id, firebase_uid FROM privacy_jobs
     WHERE kind = 'export' AND archive_expires_at IS NOT NULL
       AND archive_expires_at < ?1 LIMIT 50
  `).bind(now).all<{ id: string; firebase_uid: string }>();
  for (const job of jobs.results ?? []) {
    const prefix = `privacy-exports/${job.firebase_uid}/${job.id}/`;
    while (true) {
      const listed = await env.FILES.list({ prefix, limit: 1000 });
      if (!listed.objects.length) break;
      await env.FILES.delete(listed.objects.map((object) => object.key));
    }
    await env.DB.prepare("DELETE FROM privacy_archive_entries WHERE job_id = ?1")
      .bind(job.id).run();
    await env.DB.prepare("DELETE FROM privacy_jobs WHERE id = ?1 AND kind = 'export'")
      .bind(job.id).run();
  }
}
