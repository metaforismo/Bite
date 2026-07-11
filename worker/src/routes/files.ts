/**
 * File upload + analysis routes.
 *
 *   POST /v1/files/upload-url   issue a presigned R2 PUT URL + fileId
 *   POST /v1/files/:id/analyze  kick off lab parsing on an uploaded file
 *   GET  /v1/files/:id          metadata + status
 */
import { Hono } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { and, eq, lt, or } from "drizzle-orm";
import { z } from "zod";
import { files, labReports } from "../db/schema";
import type { AppBindings } from "../types";
import { LLMRouter } from "../llm/router";
import { analyzeStoredFileOnce } from "../jobs/file-analysis-once";
import { hasActiveDeletion } from "../privacy/barrier";
import { encryptForUser } from "../encryption";
import {
  FILE_ENCRYPTION_VERSION,
  DEFAULT_FILE_ENCRYPTION_KEY_ID,
  SUPPORTED_HEALTH_DOCUMENT_TYPES,
  fileEncryptionContext,
  hasExpectedFileSignature,
  sha256Hex,
} from "../health-file-security";

const router = new Hono<AppBindings>();

// AES-GCM is not a streaming primitive in WebCrypto. Keep enough headroom for
// request bytes, plaintext, ciphertext, and runtime overhead under Worker
// memory limits. Larger documents must be compressed client-side.
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const STALE_UPLOAD_CLAIM_MS = 15 * 60 * 1000;
const supportedMimeTypes = new Set<string>(SUPPORTED_HEALTH_DOCUMENT_TYPES);

const uploadUrlBody = z
  .object({
    mimeType: z.enum(SUPPORTED_HEALTH_DOCUMENT_TYPES),
    displayName: z.string().min(1).max(255),
    sizeBytes: z.number().int().min(1).max(MAX_FILE_BYTES),
  })
  .strict();

router.post("/files/upload-url", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const parsed = uploadUrlBody.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  }

  const fileId = crypto.randomUUID();
  const r2Key = `users/${uid}/uploads/${fileId}`;
  const now = Date.now();

  const db = drizzle(c.env.DB);
  await db.insert(files).values({
    id: fileId,
    firebaseUid: uid,
    r2Key,
    mimeType: parsed.data.mimeType,
    sizeBytes: parsed.data.sizeBytes,
    uploadedAt: now,
    uploadState: "pending",
    uploadStartedAt: null,
  });

  // Cloudflare R2 supports presigned PUTs only via the S3-compatible API.
  // If you've configured a custom domain + S3 access, replace this proxy URL
  // with a real presigned URL. For now we expose a same-origin proxy so the
  // iOS client can upload bytes via the worker (worker re-encrypts + writes
  // to R2 on the user's behalf).
  const uploadUrl = new URL(c.req.url);
  uploadUrl.pathname = `/v1/files/${fileId}/upload`;
  uploadUrl.search = "";

  return c.json({ fileId, uploadUrl: uploadUrl.toString() });
});

/**
 * Same-origin upload proxy — iOS PUTs plaintext over authenticated HTTPS.
 * The worker validates and encrypts it before R2; plaintext is never written
 * to object storage.
 */
router.put("/files/:id/upload", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const id = c.req.param("id");
  const db = drizzle(c.env.DB);
  const fileRow = (
    await db
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.firebaseUid, uid)))
      .limit(1)
  )[0];
  if (!fileRow) return c.json({ error: "not_found" }, 404);

  const requestMimeType = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!requestMimeType || requestMimeType !== fileRow.mimeType || !supportedMimeTypes.has(requestMimeType)) {
    return c.json({ error: "content_type_mismatch" }, 415);
  }

  const contentLengthHeader = c.req.header("content-length");
  if (!contentLengthHeader) {
    return c.json({ error: "content_length_required" }, 411);
  }
  const declaredLength = Number(contentLengthHeader);
  if (!Number.isSafeInteger(declaredLength) || declaredLength < 1) {
    return c.json({ error: "invalid_content_length" }, 400);
  }
  if (declaredLength > MAX_FILE_BYTES) {
    return c.json({ error: "file_too_large" }, 413);
  }
  if (declaredLength !== fileRow.sizeBytes) {
    return c.json({ error: "size_mismatch", expected: fileRow.sizeBytes, received: declaredLength }, 400);
  }

  let plaintext: Uint8Array;
  try {
    plaintext = await readBodyWithLimit(c.req.raw, fileRow.sizeBytes);
  } catch (error) {
    if ((error as Error).message === "upload_body_exceeds_declared_size") {
      return c.json({ error: "file_too_large" }, 413);
    }
    throw error;
  }
  if (plaintext.byteLength !== fileRow.sizeBytes) {
    return c.json(
      { error: "size_mismatch", expected: fileRow.sizeBytes, received: plaintext.byteLength },
      400
    );
  }
  if (!hasExpectedFileSignature(plaintext, fileRow.mimeType)) {
    return c.json({ error: "invalid_file_signature" }, 415);
  }

  const ciphertext = await encryptForUser(
    plaintext,
    uid,
    c.env.FILE_ENCRYPTION_MASTER_KEY,
    fileEncryptionContext(id, fileRow.mimeType)
  );

  const claimTime = Date.now();
  const claimToken = crypto.randomUUID();
  const claimed = await db
    .update(files)
    .set({ uploadState: "uploading", uploadStartedAt: claimTime, uploadClaimToken: claimToken })
    .where(
      and(
        eq(files.id, id),
        eq(files.firebaseUid, uid),
        or(
          eq(files.uploadState, "pending"),
          and(
            eq(files.uploadState, "uploading"),
            lt(files.uploadStartedAt, claimTime - STALE_UPLOAD_CLAIM_MS)
          )
        )
      )
    )
    .returning({ id: files.id });
  if (claimed.length !== 1) {
    return c.json({ error: "file_already_uploaded" }, 409);
  }

  // Each claim writes a distinct object. A stale worker can therefore never
  // overwrite the object selected by a newer claim.
  const candidateR2Key = `${fileRow.r2Key}/objects/${claimToken}`;
  if (await hasActiveDeletion(c.env, uid)) {
    await db.update(files)
      .set({ uploadState: "pending", uploadStartedAt: null, uploadClaimToken: null })
      .where(and(eq(files.id, id), eq(files.firebaseUid, uid), eq(files.uploadClaimToken, claimToken)));
    return c.json({ error: "account_deletion_in_progress" }, 409);
  }
  try {
    await c.env.FILES.put(candidateR2Key, ciphertext, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: {
        encryption: FILE_ENCRYPTION_VERSION,
        keyId: c.env.FILE_ENCRYPTION_KEY_ID ?? DEFAULT_FILE_ENCRYPTION_KEY_ID,
        originalMimeType: fileRow.mimeType,
        plaintextBytes: String(plaintext.byteLength),
        plaintextSha256: await sha256Hex(plaintext),
      },
    });
  } catch (error) {
    await db
      .update(files)
      .set({ uploadState: "pending", uploadStartedAt: null, uploadClaimToken: null })
      .where(
        and(
          eq(files.id, id),
          eq(files.firebaseUid, uid),
          eq(files.uploadState, "uploading"),
          eq(files.uploadClaimToken, claimToken)
        )
      );
    throw error;
  }

  if (await hasActiveDeletion(c.env, uid)) {
    await c.env.FILES.delete(candidateR2Key);
    return c.json({ error: "account_deletion_in_progress" }, 409);
  }

  // Keep finalization separate from the R2 write. If D1 returns an ambiguous
  // transport error after committing, deleting the candidate could destroy a
  // successfully published object. A later retention job can safely remove an
  // unreferenced candidate; only an explicit zero-row result is deleted here.
  const finalized = await db
      .update(files)
      .set({
        r2Key: candidateR2Key,
        uploadState: "stored",
        uploadStartedAt: null,
        uploadClaimToken: null,
      })
      .where(
        and(
          eq(files.id, id),
          eq(files.firebaseUid, uid),
          eq(files.uploadState, "uploading"),
          eq(files.uploadClaimToken, claimToken)
        )
      )
      .returning({ id: files.id });
  if (finalized.length !== 1) {
    await c.env.FILES.delete(candidateR2Key);
    return c.json({ error: "upload_claim_expired" }, 409);
  }
  return c.json({ ok: true });
});

async function readBodyWithLimit(request: Request, expectedBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > expectedBytes || total > MAX_FILE_BYTES) {
        await reader.cancel("upload exceeds declared size");
        throw new Error("upload_body_exceeds_declared_size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

router.post("/files/:id/analyze", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const id = c.req.param("id");
  const db = drizzle(c.env.DB);
  const row = (
    await db
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.firebaseUid, uid)))
      .limit(1)
  )[0];
  if (!row) return c.json({ error: "not_found" }, 404);
  const llm = new LLMRouter(c.env);
  try {
    const result = await analyzeStoredFileOnce({
      uid,
      fileId: id,
      env: c.env,
      db,
      llm,
    });
    if (result.status === "analyzing") {
      return c.json({ fileId: id, status: "analyzing" }, 202);
    }
    return c.json({ fileId: id, labReportId: result.labReportId, status: "ready" });
  } catch (error) {
    if ((error as Error).message === "file_not_ready") {
      return c.json({ error: "file_not_ready" }, 409);
    }
    return c.json({ fileId: id, status: "failed", error: "analysis_failed" }, 500);
  }
});

router.get("/files/:id", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const id = c.req.param("id");
  const db = drizzle(c.env.DB);

  const fileRow = (
    await db
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.firebaseUid, uid)))
      .limit(1)
  )[0];
  if (!fileRow) return c.json({ error: "not_found" }, 404);

  const labRow = (
    await db
      .select()
      .from(labReports)
      .where(and(eq(labReports.firebaseUid, uid), eq(labReports.fileId, id)))
      .limit(1)
  )[0];

  return c.json({ file: fileRow, labReport: labRow ?? null });
});

export default router;
