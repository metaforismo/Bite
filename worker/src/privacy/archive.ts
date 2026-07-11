import { decryptForUser, encryptForUser } from "../encryption";
import { decryptHealthFileObject, sha256Hex } from "../health-file-security";
import type { Env } from "../types";
import { PRIVACY_TABLE_REGISTRY } from "./table-registry";

const CHUNK_ROWS = 250;
const EXPORT_RETENTION_MS = 24 * 60 * 60 * 1000;

interface ArchiveCursor {
  tableIndex: number;
  lastRowid: number;
  chunkIndex: number;
  fileLastRowid: number;
}

interface PrivacyJobRow {
  id: string;
  firebase_uid: string;
  cursor_json: string | null;
  requested_at: number;
}

const includedTables = PRIVACY_TABLE_REGISTRY.filter(
  (definition) => definition.exportPolicy === "include"
);

function cursor(job: PrivacyJobRow): ArchiveCursor {
  if (!job.cursor_json) {
    return { tableIndex: 0, lastRowid: 0, chunkIndex: 0, fileLastRowid: 0 };
  }
  return JSON.parse(job.cursor_json) as ArchiveCursor;
}

function archiveAAD(jobId: string, logicalName: string): string {
  return `bite/privacy-export/v1:${jobId}:${logicalName}`;
}

function safeIdentifier(value: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error("privacy_table_invalid");
  return value;
}

function removeColumns(row: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> {
  const copy = { ...row };
  for (const column of columns) delete copy[column];
  return copy;
}

async function storeJSONEntry(args: {
  env: Env;
  uid: string;
  jobId: string;
  logicalName: string;
  value: unknown;
  rowCount?: number;
  kind: "d1_table" | "manifest";
  leaseOwner: string;
}): Promise<void> {
  await assertExportWritable(args.env, args.jobId, args.leaseOwner);
  const plain = new TextEncoder().encode(JSON.stringify(args.value));
  const sha = await sha256Hex(plain);
  const r2Key = attemptKey(args.uid, args.jobId, args.leaseOwner, args.logicalName);
  const encrypted = await encryptForUser(
    plain,
    args.uid,
    args.env.FILE_ENCRYPTION_MASTER_KEY,
    archiveAAD(args.jobId, args.logicalName)
  );
  await args.env.FILES.put(r2Key, encrypted, {
    customMetadata: { encryption: "bite-user-aes-gcm-v1", sha256: sha },
  });
  const inserted = await args.env.DB.prepare(`
    INSERT INTO privacy_archive_entries (
      id, job_id, firebase_uid, kind, logical_name, source_ref,
      r2_key, sha256, size_bytes, row_count, created_at
    ) SELECT ?1, ?2, ?3, ?4, ?5, NULL, ?6, ?7, ?8, ?9, ?10
      FROM privacy_jobs AS export_job
     WHERE export_job.id = ?2 AND export_job.kind = 'export'
       AND export_job.status = 'running' AND export_job.lease_owner = ?11
       AND export_job.lease_expires_at > ?10
       AND NOT EXISTS (
         SELECT 1 FROM privacy_jobs AS deletion_job
          WHERE deletion_job.firebase_uid = ?3 AND deletion_job.kind = 'deletion'
            AND deletion_job.status IN ('queued', 'running', 'retry')
       )
    ON CONFLICT(job_id, logical_name) DO NOTHING
  `).bind(
    crypto.randomUUID(), args.jobId, args.uid, args.kind, args.logicalName,
    r2Key, sha, plain.byteLength, args.rowCount ?? null, Date.now(), args.leaseOwner
  ).run();
  if ((inserted.meta.changes ?? 0) !== 1) {
    await args.env.FILES.delete(r2Key);
    await assertExportWritable(args.env, args.jobId, args.leaseOwner);
    // A retry by the current owner may find the immutable entry it already
    // registered before losing the invocation. Never replace that object.
    const existing = await args.env.DB.prepare(
      "SELECT 1 AS found FROM privacy_archive_entries WHERE job_id = ?1 AND logical_name = ?2"
    ).bind(args.jobId, args.logicalName).first();
    if (!existing) throw new Error("privacy_archive_registration_failed");
  }
}

function attemptKey(uid: string, jobId: string, leaseOwner: string, logicalName: string): string {
  const attempt = leaseOwner.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `privacy-exports/${uid}/${jobId}/attempts/${attempt}/${crypto.randomUUID()}/${logicalName}.enc`;
}

async function assertExportWritable(env: Env, jobId: string, leaseOwner: string): Promise<void> {
  const writable = await env.DB.prepare(`
    SELECT 1 AS writable FROM privacy_jobs AS export_job
     WHERE export_job.id = ?1 AND export_job.kind = 'export'
       AND export_job.status = 'running' AND export_job.lease_owner = ?2
       AND export_job.lease_expires_at > ?3
       AND NOT EXISTS (
         SELECT 1 FROM privacy_jobs AS deletion_job
          WHERE deletion_job.firebase_uid = export_job.firebase_uid
            AND deletion_job.kind = 'deletion'
            AND deletion_job.status IN ('queued', 'running', 'retry')
       )
  `).bind(jobId, leaseOwner, Date.now()).first();
  if (!writable) throw new Error("privacy_job_lease_lost");
}

/** Process one bounded export unit. The generic runner owns leasing/retries. */
export async function runArchiveStep(
  env: Env,
  job: PrivacyJobRow,
  leaseOwner: string
): Promise<boolean> {
  const state = cursor(job);
  if (state.tableIndex < includedTables.length) {
    const definition = includedTables[state.tableIndex];
    const table = safeIdentifier(definition.table);
    const result = await env.DB.prepare(
      `SELECT rowid AS __privacy_rowid, * FROM ${table}
        WHERE firebase_uid = ?1 AND rowid > ?2
        ORDER BY rowid LIMIT ?3`
    ).bind(job.firebase_uid, state.lastRowid, CHUNK_ROWS).all<Record<string, unknown>>();
    const rows = result.results ?? [];
    if (rows.length === 0) {
      state.tableIndex += 1;
      state.lastRowid = 0;
      state.chunkIndex = 0;
    } else {
      const sanitized = rows.map((row) => {
        const rowid = Number(row.__privacy_rowid);
        state.lastRowid = Math.max(state.lastRowid, rowid);
        return removeColumns(row, ["__privacy_rowid", ...definition.redactColumns]);
      });
      const logicalName = `cloud/d1/${table}/${String(state.chunkIndex).padStart(6, "0")}.json`;
      await storeJSONEntry({
        env, uid: job.firebase_uid, jobId: job.id, logicalName,
        value: sanitized, rowCount: sanitized.length, kind: "d1_table", leaseOwner,
      });
      state.chunkIndex += 1;
    }
    await saveCursor(env, job.id, leaseOwner, state);
    return false;
  }

  const fileResult = await env.DB.prepare(`
    SELECT rowid AS __privacy_rowid, id, r2_key, mime_type
      FROM files
     WHERE firebase_uid = ?1 AND upload_state = 'stored' AND rowid > ?2
     ORDER BY rowid LIMIT 1
  `).bind(job.firebase_uid, state.fileLastRowid).first<{
    __privacy_rowid: number; id: string; r2_key: string; mime_type: string;
  }>();
  if (fileResult) {
    await assertExportWritable(env, job.id, leaseOwner);
    const object = await env.FILES.get(fileResult.r2_key);
    if (!object) throw new Error("privacy_export_source_file_missing");
    const extension = fileResult.mime_type === "application/pdf" ? "pdf" :
      fileResult.mime_type === "image/png" ? "png" : "jpg";
    const logicalName = `cloud/files/${fileResult.id}/original.${extension}`;
    const r2Key = attemptKey(job.firebase_uid, job.id, leaseOwner, logicalName);
    await env.FILES.put(r2Key, object.body, {
      httpMetadata: object.httpMetadata,
      customMetadata: object.customMetadata,
    });
    const sha = object.customMetadata?.plaintextSha256;
    const bytes = Number(object.customMetadata?.plaintextBytes);
    if (!sha || !Number.isSafeInteger(bytes) || bytes < 0) {
      await env.FILES.delete(r2Key);
      throw new Error("privacy_export_source_file_metadata_invalid");
    }
    const inserted = await env.DB.prepare(`
      INSERT INTO privacy_archive_entries (
        id, job_id, firebase_uid, kind, logical_name, source_ref,
        r2_key, sha256, size_bytes, row_count, created_at
      ) SELECT ?1, ?2, ?3, 'r2_object', ?4, ?5, ?6, ?7, ?8, NULL, ?9
        FROM privacy_jobs AS export_job
       WHERE export_job.id = ?2 AND export_job.kind = 'export'
         AND export_job.status = 'running' AND export_job.lease_owner = ?10
         AND export_job.lease_expires_at > ?9
         AND NOT EXISTS (
           SELECT 1 FROM privacy_jobs AS deletion_job
            WHERE deletion_job.firebase_uid = ?3 AND deletion_job.kind = 'deletion'
              AND deletion_job.status IN ('queued', 'running', 'retry')
         )
      ON CONFLICT(job_id, logical_name) DO NOTHING
    `).bind(
      crypto.randomUUID(), job.id, job.firebase_uid, logicalName,
      JSON.stringify({ fileId: fileResult.id, mimeType: fileResult.mime_type }),
      r2Key, sha, bytes, Date.now(), leaseOwner
    ).run();
    if ((inserted.meta.changes ?? 0) !== 1) {
      await env.FILES.delete(r2Key);
      await assertExportWritable(env, job.id, leaseOwner);
      const existing = await env.DB.prepare(
        "SELECT 1 AS found FROM privacy_archive_entries WHERE job_id = ?1 AND logical_name = ?2"
      ).bind(job.id, logicalName).first();
      if (!existing) throw new Error("privacy_archive_registration_failed");
    }
    state.fileLastRowid = fileResult.__privacy_rowid;
    await saveCursor(env, job.id, leaseOwner, state);
    return false;
  }

  const entries = await env.DB.prepare(`
    SELECT id, kind, logical_name, sha256, size_bytes, row_count
      FROM privacy_archive_entries
     WHERE job_id = ?1 AND kind != 'manifest'
     ORDER BY logical_name
  `).bind(job.id).all<Record<string, unknown>>();
  const excluded = PRIVACY_TABLE_REGISTRY
    .filter((definition) => definition.exportPolicy === "exclude_operational")
    .map((definition) => ({
      table: definition.table,
      reason: "operational_or_credential_state",
      redactedColumns: definition.redactColumns,
    }));
  const manifest = {
    format: "com.bite.privacy-export",
    formatVersion: 1,
    jobId: job.id,
    capturedFrom: new Date(job.requested_at).toISOString(),
    completedAt: new Date().toISOString(),
    consistency: "resumable bounded capture; records may change between chunks",
    namespaces: ["cloud"],
    entries: entries.results ?? [],
    excluded,
  };
  const logicalName = "manifest.json";
  await storeJSONEntry({
    env, uid: job.firebase_uid, jobId: job.id, logicalName,
    value: manifest, kind: "manifest", leaseOwner,
  });
  const manifestRow = await env.DB.prepare(
    "SELECT r2_key FROM privacy_archive_entries WHERE job_id = ?1 AND kind = 'manifest' LIMIT 1"
  ).bind(job.id).first<{ r2_key: string }>();
  const completed = await env.DB.prepare(`
    UPDATE privacy_jobs
       SET status = 'completed', stage = 'complete', completed_at = ?2,
           archive_manifest_r2_key = ?3, archive_expires_at = ?4,
           lease_owner = NULL, lease_expires_at = NULL, error_code = NULL
     WHERE id = ?1 AND lease_owner = ?5
  `).bind(
    job.id, Date.now(), manifestRow?.r2_key ?? null,
    Date.now() + EXPORT_RETENTION_MS, leaseOwner
  ).run();
  if ((completed.meta.changes ?? 0) !== 1) throw new Error("privacy_job_lease_lost");
  return true;
}

async function saveCursor(
  env: Env,
  jobId: string,
  leaseOwner: string,
  state: ArchiveCursor
): Promise<void> {
  const updated = await env.DB.prepare(`
    UPDATE privacy_jobs SET cursor_json = ?2, heartbeat_at = ?3
     WHERE id = ?1 AND lease_owner = ?4
  `).bind(jobId, JSON.stringify(state), Date.now(), leaseOwner).run();
  if ((updated.meta.changes ?? 0) !== 1) throw new Error("privacy_job_lease_lost");
}

export async function downloadArchiveEntry(
  env: Env,
  uid: string,
  jobId: string,
  entryId: string
): Promise<Response | null> {
  const entry = await env.DB.prepare(`
    SELECT kind, logical_name, source_ref, r2_key, sha256, size_bytes
      FROM privacy_archive_entries
     WHERE id = ?1 AND job_id = ?2 AND firebase_uid = ?3
     LIMIT 1
  `).bind(entryId, jobId, uid).first<{
    kind: string; logical_name: string; source_ref: string | null;
    r2_key: string; sha256: string; size_bytes: number;
  }>();
  if (!entry) return null;
  const object = await env.FILES.get(entry.r2_key);
  if (!object) throw new Error("privacy_archive_entry_missing");
  let plain: Uint8Array;
  let contentType = "application/json";
  if (entry.kind === "r2_object") {
    const source = JSON.parse(entry.source_ref ?? "{}") as { fileId?: string; mimeType?: string };
    if (!source.fileId || !source.mimeType) throw new Error("privacy_archive_source_invalid");
    plain = await decryptHealthFileObject({
      object,
      uid,
      fileId: source.fileId,
      mimeType: source.mimeType,
      currentKey: env.FILE_ENCRYPTION_MASTER_KEY,
      currentKeyId: env.FILE_ENCRYPTION_KEY_ID,
      previousKey: env.FILE_ENCRYPTION_PREVIOUS_MASTER_KEY,
      previousKeyId: env.FILE_ENCRYPTION_PREVIOUS_KEY_ID,
    });
    contentType = source.mimeType;
  } else {
    plain = await decryptForUser(
      await object.arrayBuffer(), uid, env.FILE_ENCRYPTION_MASTER_KEY,
      archiveAAD(jobId, entry.logical_name)
    );
  }
  if (plain.byteLength !== entry.size_bytes || await sha256Hex(plain) !== entry.sha256) {
    throw new Error("privacy_archive_integrity_failed");
  }
  const filename = entry.logical_name.split("/").pop()?.replace(/[^a-zA-Z0-9._-]/g, "_") ?? "entry";
  return new Response(plain, {
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Bite-SHA256": entry.sha256,
    },
  });
}
