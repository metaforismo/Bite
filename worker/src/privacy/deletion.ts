import { deleteFirebaseIdentity } from "../middleware/auth";
import { decryptGoogleSecret } from "../oauth/google-health-crypto";
import { revokeGoogleToken } from "../oauth/google-health-client";
import type { Env } from "../types";
import { PRIVACY_TABLE_REGISTRY } from "./table-registry";

interface DeletionJob {
  id: string;
  firebase_uid: string;
  stage: string;
  cursor_json: string | null;
  empty_sweep_count: number;
  subject_digest: string;
  result_json: string | null;
  requested_at: number;
}

interface DeletionCursor {
  tableIndex?: number;
  memoryRowid?: number;
  r2PrefixIndex?: number;
}

const deletionTables = PRIVACY_TABLE_REGISTRY
  .filter((definition) => !["privacy_jobs", "users"].includes(definition.table))
  .sort((a, b) => a.deletionOrder - b.deletionOrder);

function parseCursor(job: DeletionJob): DeletionCursor {
  return job.cursor_json ? JSON.parse(job.cursor_json) as DeletionCursor : {};
}

async function move(
  env: Env,
  jobId: string,
  leaseOwner: string,
  stage: string,
  cursor: DeletionCursor = {}
): Promise<void> {
  const updated = await env.DB.prepare(`
    UPDATE privacy_jobs
       SET stage = ?2, cursor_json = ?3, heartbeat_at = ?4, error_code = NULL
     WHERE id = ?1 AND lease_owner = ?5
  `).bind(jobId, stage, JSON.stringify(cursor), Date.now(), leaseOwner).run();
  if ((updated.meta.changes ?? 0) !== 1) throw new Error("privacy_job_lease_lost");
}

export async function runDeletionStep(
  env: Env,
  job: DeletionJob,
  leaseOwner: string
): Promise<boolean> {
  const uid = job.firebase_uid;
  if (!uid) throw new Error("privacy_deletion_subject_missing");
  const state = parseCursor(job);

  switch (job.stage) {
    case "fence": {
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE google_health_oauth_attempts
             SET status = 'cancelled', error_code = 'account_deletion_in_progress', completed_at = ?2
           WHERE firebase_uid = ?1 AND status IN ('pending', 'claimed')
        `).bind(uid, Date.now()),
        env.DB.prepare(`
          UPDATE google_health_connections
             SET status = 'revocation_pending', revocation_requested_at = ?2,
                 token_version = token_version + 1, updated_at = ?2
           WHERE firebase_uid = ?1
        `).bind(uid, Date.now()),
        env.DB.prepare(`
          UPDATE google_health_sync_checkpoints
             SET status = 'deletion_fenced', lease_owner = NULL, lease_expires_at = NULL,
                 next_attempt_at = NULL, next_poll_at = NULL, updated_at = ?2
           WHERE firebase_uid = ?1
        `).bind(uid, Date.now()),
        env.DB.prepare(`
          UPDATE privacy_jobs
             SET status = 'cancelled', stage = 'cancelled', completed_at = ?2,
                 error_code = 'account_deletion_in_progress', next_attempt_at = NULL,
                 lease_owner = NULL, lease_expires_at = NULL
           WHERE firebase_uid = ?1 AND kind = 'export'
             AND (
               status IN ('queued', 'retry') OR
               (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?2))
             )
        `).bind(uid, now),
      ]);
      // A worker admitted before the deletion barrier may be between an R2
      // write and its fenced D1 registration. It will observe the deletion,
      // clean its attempt object and relinquish its lease. Do not begin any
      // destructive sweep until every live export lease has gone away.
      const activeExport = await env.DB.prepare(`
        SELECT 1 AS active FROM privacy_jobs
         WHERE firebase_uid = ?1 AND kind = 'export' AND status = 'running'
           AND lease_owner IS NOT NULL AND lease_expires_at > ?2 LIMIT 1
      `).bind(uid, Date.now()).first();
      if (activeExport) return false;
      await move(env, job.id, leaseOwner, "google_revoke");
      return false;
    }
    case "google_revoke": {
      const connection = await env.DB.prepare(`
        SELECT encrypted_refresh_token FROM google_health_connections
         WHERE firebase_uid = ?1 LIMIT 1
      `).bind(uid).first<{ encrypted_refresh_token: string }>();
      let result = "not_connected";
      if (connection) {
        const token = await decryptGoogleSecret(
          connection.encrypted_refresh_token,
          uid,
          "refresh_token",
          "connection",
          env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
        );
        try {
          result = await revokeGoogleToken(token);
        } catch (error) {
          // Do not retain a local credential forever when Google is
          // unavailable. Before this deadline the runner retries and never
          // reports revocation as confirmed.
          if (Date.now() - job.requested_at < 24 * 60 * 60 * 1000) throw error;
          result = "revocation_unconfirmed_deadline";
        }
        await env.DB.prepare("DELETE FROM google_health_connections WHERE firebase_uid = ?1")
          .bind(uid).run();
      }
      const recorded = await env.DB.prepare(`
        UPDATE privacy_jobs SET result_json = ?2
         WHERE id = ?1 AND lease_owner = ?3
      `).bind(job.id, JSON.stringify({ googleRevocation: result }), leaseOwner).run();
      if ((recorded.meta.changes ?? 0) !== 1) throw new Error("privacy_job_lease_lost");
      await move(env, job.id, leaseOwner, "vectorize", { memoryRowid: 0 });
      return false;
    }
    case "vectorize": {
      if (env.LEGACY_FILE_VECTOR_AUDIT_COMPLETE !== "true") {
        throw new Error("legacy_file_vector_audit_required");
      }
      const records = await env.DB.prepare(`
        SELECT id, vector_id, namespace FROM vector_index_records
         WHERE firebase_uid = ?1 ORDER BY rowid LIMIT 100
      `).bind(uid).all<{ id: string; vector_id: string; namespace: string }>();
      const rows = records.results ?? [];
      if (rows.length > 0) {
        const memoryIDs = rows.filter((row) => row.namespace === "memories").map((row) => row.vector_id);
        const fileIDs = rows.filter((row) => row.namespace === "files").map((row) => row.vector_id);
        if (memoryIDs.length) await env.VECTOR_INDEX_MEMORIES.deleteByIds(memoryIDs);
        if (fileIDs.length) await env.VECTOR_INDEX_FILES.deleteByIds(fileIDs);
        const placeholders = rows.map(() => "?").join(",");
        await env.DB.prepare(`DELETE FROM vector_index_records WHERE id IN (${placeholders})`)
          .bind(...rows.map((row) => row.id)).run();
        return false;
      }
      // Backfill safety for memory vectors created before the ledger migration.
      const memory = await env.DB.prepare(`
        SELECT rowid AS rowid, id FROM memories
         WHERE firebase_uid = ?1 AND rowid > ?2 ORDER BY rowid LIMIT 100
      `).bind(uid, state.memoryRowid ?? 0).all<{ rowid: number; id: string }>();
      const memoryRows = memory.results ?? [];
      if (memoryRows.length > 0) {
        await env.VECTOR_INDEX_MEMORIES.deleteByIds(memoryRows.map((row) => row.id));
        state.memoryRowid = memoryRows[memoryRows.length - 1].rowid;
        await move(env, job.id, leaseOwner, "vectorize", state);
        return false;
      }
      await move(env, job.id, leaseOwner, "r2", { r2PrefixIndex: 0 });
      return false;
    }
    case "r2": {
      const prefixes = [`users/${uid}/`, `privacy-exports/${uid}/`];
      const index = state.r2PrefixIndex ?? 0;
      if (index < prefixes.length) {
        const listed = await env.FILES.list({ prefix: prefixes[index], limit: 1000 });
        if (listed.objects.length > 0) {
          await env.FILES.delete(listed.objects.map((object) => object.key));
          return false;
        }
        state.r2PrefixIndex = index + 1;
        await move(env, job.id, leaseOwner, "r2", state);
        return false;
      }
      await move(env, job.id, leaseOwner, "d1", { tableIndex: 0 });
      return false;
    }
    case "d1": {
      const index = state.tableIndex ?? 0;
      if (index < deletionTables.length) {
        const table = deletionTables[index].table;
        if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error("privacy_table_invalid");
        const result = await env.DB.prepare(`
          DELETE FROM ${table}
           WHERE rowid IN (
             SELECT rowid FROM ${table} WHERE firebase_uid = ?1 LIMIT 500
           )
        `).bind(uid).run();
        if ((result.meta.changes ?? 0) === 0) {
          state.tableIndex = index + 1;
          await move(env, job.id, leaseOwner, "d1", state);
        }
        return false;
      }
      await move(env, job.id, leaseOwner, "quiescence");
      return false;
    }
    case "quiescence": {
      const dirty = await hasResidualData(env, uid);
      if (dirty) {
        await move(env, job.id, leaseOwner, "vectorize", { memoryRowid: 0 });
        return false;
      }
      if (job.empty_sweep_count < 1) {
        const repeated = await env.DB.prepare(`
          UPDATE privacy_jobs SET empty_sweep_count = empty_sweep_count + 1,
            stage = 'vectorize', cursor_json = ?2, heartbeat_at = ?3 WHERE id = ?1
              AND lease_owner = ?4
        `).bind(job.id, JSON.stringify({ memoryRowid: 0 }), Date.now(), leaseOwner).run();
        if ((repeated.meta.changes ?? 0) !== 1) throw new Error("privacy_job_lease_lost");
        return false;
      }
      await move(env, job.id, leaseOwner, "identity");
      return false;
    }
    case "identity": {
      // A writer admitted before the barrier may finish after the second
      // sweep. Recheck immediately before identity removal and reconverge.
      if (await hasResidualData(env, uid)) {
        await move(env, job.id, leaseOwner, "vectorize", { memoryRowid: 0 });
        return false;
      }
      const stillOwned = await env.DB.prepare(`
        SELECT 1 AS owned FROM privacy_jobs
         WHERE id = ?1 AND lease_owner = ?2 AND lease_expires_at > ?3
      `).bind(job.id, leaseOwner, Date.now()).first();
      if (!stillOwned) throw new Error("privacy_job_lease_lost");
      await env.DB.prepare(
        "DELETE FROM privacy_jobs WHERE firebase_uid = ?1 AND id != ?2"
      ).bind(uid, job.id).run();
      await env.DB.prepare("DELETE FROM users WHERE firebase_uid = ?1").bind(uid).run();
      try {
        await deleteFirebaseIdentity(env, uid);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "auth/user-not-found") throw error;
      }
      const prior = job.result_json ? JSON.parse(job.result_json) as Record<string, unknown> : {};
      const completed = await env.DB.prepare(`
        UPDATE privacy_jobs
           SET firebase_uid = NULL, status = 'completed', stage = 'complete',
               completed_at = ?2, result_json = ?3, lease_owner = NULL,
               lease_expires_at = NULL, error_code = NULL
         WHERE id = ?1 AND lease_owner = ?4
      `).bind(
        job.id, Date.now(),
        JSON.stringify({ ...prior, subjectDigest: job.subject_digest }),
        leaseOwner
      ).run();
      if ((completed.meta.changes ?? 0) !== 1) throw new Error("privacy_job_lease_lost");
      return true;
    }
    default:
      throw new Error("privacy_deletion_stage_invalid");
  }
}

async function hasResidualData(env: Env, uid: string): Promise<boolean> {
  const vector = await env.DB.prepare(
    "SELECT 1 AS found FROM vector_index_records WHERE firebase_uid = ?1 LIMIT 1"
  ).bind(uid).first();
  if (vector) return true;
  for (const definition of deletionTables) {
    const table = definition.table;
    const row = await env.DB.prepare(
      `SELECT 1 AS found FROM ${table} WHERE firebase_uid = ?1 LIMIT 1`
    ).bind(uid).first();
    if (row) return true;
  }
  for (const prefix of [`users/${uid}/`, `privacy-exports/${uid}/`]) {
    if ((await env.FILES.list({ prefix, limit: 1 })).objects.length > 0) return true;
  }
  return false;
}
