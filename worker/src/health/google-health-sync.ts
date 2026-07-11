import { and, eq, isNull, lte, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { googleHealthConnections, googleHealthSyncCheckpoints } from "../db/schema";
import type { Env } from "../types";
import { GoogleConnectionUnavailableError } from "../oauth/google-health-token-store";
import { hasActiveDeletion } from "../privacy/barrier";
import {
  fetchGoogleHealthPage, GOOGLE_HEALTH_SYNC_DATA_TYPES, GoogleHealthApiError,
  type GoogleHealthSyncDataType,
} from "./google-health-api";
import { GoogleHealthMappingError, mapGoogleHealthCivilDataPoint, mapGoogleHealthDataPoint } from "./google-health-mapper";
import { persistGoogleCivilObservations, tombstoneAbsentGoogleCivilObservations } from "./google-health-civil-store";
import {
  clearGoogleScanMembership, persistGoogleObservations,
  recordGoogleScanMembership, tombstoneAbsentGoogleObservations,
  GoogleSyncFenceLostError,
} from "./google-health-observation-store";

// Four provider attempts may honor Retry-After for up to 60 seconds each;
// keep the lease comfortably beyond that bounded retry envelope.
const LEASE_MS = 10 * 60 * 1000;
const SAFETY_LAG_MS = 5 * 60 * 1000;
const OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STEADY_STATE_POLL_MS = 15 * 60 * 1000;

export interface GoogleHealthSyncResult {
  dataType: GoogleHealthSyncDataType;
  status: "completed" | "partial" | "busy" | "retry_wait" | "blocked";
  pages: number;
  accepted: number;
  duplicates: number;
  deleted: number;
  quarantined: number;
  errorCode?: string;
}

export async function syncGoogleHealthDataType(
  env: Env,
  uid: string,
  dataType: GoogleHealthSyncDataType,
  options: { maxPages: number; backfillDays: number; rescanDays?: number; now?: number;
    targetedWindow?: { startAt: number; endAt: number; checkpointKey: string } }
): Promise<GoogleHealthSyncResult> {
  if (await hasActiveDeletion(env, uid)) {
    return {
      dataType, status: "blocked", pages: 0, accepted: 0,
      duplicates: 0, deleted: 0, quarantined: 0, errorCode: "account_deletion_in_progress",
    };
  }
  const now = options.now ?? Date.now();
  const checkpointDataType = options.targetedWindow?.checkpointKey ?? dataType;
  const db = drizzle(env.DB);
  await db.insert(googleHealthSyncCheckpoints).values({
    firebaseUid: uid, dataType: checkpointDataType, status: "idle", consecutiveFailures: 0, updatedAt: now,
  }).onConflictDoNothing();
  const leaseOwner = crypto.randomUUID();
  const claimed = await db.update(googleHealthSyncCheckpoints).set({
    status: "running", leaseOwner, leaseExpiresAt: now + LEASE_MS, updatedAt: now,
  }).where(and(
    eq(googleHealthSyncCheckpoints.firebaseUid, uid),
    eq(googleHealthSyncCheckpoints.dataType, checkpointDataType),
    or(isNull(googleHealthSyncCheckpoints.leaseExpiresAt), lte(googleHealthSyncCheckpoints.leaseExpiresAt, now)),
    or(isNull(googleHealthSyncCheckpoints.nextAttemptAt), lte(googleHealthSyncCheckpoints.nextAttemptAt, now))
  )).returning();
  if (claimed.length === 0) {
    const current = (await db.select().from(googleHealthSyncCheckpoints).where(and(
      eq(googleHealthSyncCheckpoints.firebaseUid, uid), eq(googleHealthSyncCheckpoints.dataType, checkpointDataType)
    )).limit(1))[0];
    return {
      dataType,
      status: current?.nextAttemptAt && current.nextAttemptAt > now ? "retry_wait" : "busy",
      pages: 0, accepted: 0, duplicates: 0, deleted: 0, quarantined: 0,
      errorCode: current?.lastErrorCode ?? undefined,
    };
  }

  let checkpoint = claimed[0];
  if (!checkpoint.scanId || checkpoint.windowStartAt === null || checkpoint.windowEndAt === null) {
    const windowEndAt = options.targetedWindow?.endAt ?? now - SAFETY_LAG_MS;
    const initialStart = windowEndAt - Math.min(Math.max(options.backfillDays, 1), 90) * DAY_MS;
    const repairStart = options.rescanDays
      ? windowEndAt - Math.min(Math.max(options.rescanDays, 1), 90) * DAY_MS
      : null;
    const windowStartAt = options.targetedWindow?.startAt ?? repairStart ?? (checkpoint.highWatermarkAt === null
      ? initialStart
      : Math.max(checkpoint.highWatermarkAt - OVERLAP_MS, windowEndAt - 90 * DAY_MS));
    const scanId = crypto.randomUUID();
    const initialized = await db.update(googleHealthSyncCheckpoints).set({
      scanId, windowStartAt, windowEndAt, pageToken: null, quarantinedCount: 0,
      leaseExpiresAt: now + LEASE_MS, updatedAt: now,
    }).where(and(
      eq(googleHealthSyncCheckpoints.firebaseUid, uid),
      eq(googleHealthSyncCheckpoints.dataType, checkpointDataType),
      eq(googleHealthSyncCheckpoints.leaseOwner, leaseOwner)
    )).returning();
    if (initialized.length === 0) return empty(dataType, "busy");
    checkpoint = initialized[0];
  }

  let pages = 0;
  let accepted = 0;
  let duplicates = 0;
  let deleted = 0;
  let quarantined = checkpoint.quarantinedCount;
  try {
    while (pages < Math.min(Math.max(options.maxPages, 1), 10)) {
      const page = await fetchGoogleHealthPage(env, uid, {
        dataType,
        windowStartAt: checkpoint.windowStartAt!,
        windowEndAt: checkpoint.windowEndAt!,
        pageToken: checkpoint.pageToken,
      });
      const civilType = dataType.startsWith("daily-");
      const observations = [];
      const civilObservations = [];
      for (const raw of page.dataPoints) {
        try {
          if (civilType) civilObservations.push(...await mapGoogleHealthCivilDataPoint(dataType as Extract<GoogleHealthSyncDataType, `daily-${string}`>, raw, now));
          else if (!isSessionDataType(dataType) || sessionIsInPhysicalWindow(dataType, raw, checkpoint.windowStartAt!, checkpoint.windowEndAt!)) {
            observations.push(...await mapGoogleHealthDataPoint(dataType, raw, now));
          }
        } catch (error) {
          if (!(error instanceof GoogleHealthMappingError)) throw error;
          await quarantineGooglePoint(env.DB, uid, dataType, checkpoint.scanId!, checkpoint.pageToken, raw, error.code, now);
          quarantined += 1;
        }
      }
      const fence = { dataType, checkpointDataType, scanId: checkpoint.scanId!, leaseOwner };
      const writes = await persistGoogleObservations(env.DB, uid, observations, now, fence);
      const civilWrites = await persistGoogleCivilObservations(env.DB, uid, civilObservations, now, fence);
      accepted += writes.accepted + civilWrites.accepted;
      duplicates += writes.duplicates + civilWrites.duplicates;
      await recordGoogleScanMembership(env.DB, uid, dataType, checkpoint.scanId!, [...observations, ...civilObservations], fence);
      pages += 1;

      if (page.nextPageToken) {
        const advanced = await db.update(googleHealthSyncCheckpoints).set({
          pageToken: page.nextPageToken, quarantinedCount: quarantined, leaseExpiresAt: now + LEASE_MS, updatedAt: now,
        }).where(and(
          eq(googleHealthSyncCheckpoints.firebaseUid, uid),
          eq(googleHealthSyncCheckpoints.dataType, checkpointDataType),
          eq(googleHealthSyncCheckpoints.leaseOwner, leaseOwner),
          eq(googleHealthSyncCheckpoints.scanId, checkpoint.scanId!)
        )).returning();
        if (advanced.length === 0) throw new Error("sync_lease_lost");
        checkpoint = advanced[0];
        continue;
      }

      // A quarantined point may be the only representation of a previously
      // stored fact. Keep the successfully mapped rows, but do not infer
      // absence from an incomplete authoritative scan.
      deleted = quarantined > 0 ? 0 : civilType
        ? await tombstoneAbsentGoogleCivilObservations(env.DB, uid, dataType, checkpoint.scanId!, checkpoint.windowStartAt!, checkpoint.windowEndAt!, now, fence)
        : await tombstoneAbsentGoogleObservations(env.DB, uid, dataType, checkpoint.scanId!, checkpoint.windowStartAt!, checkpoint.windowEndAt!, now, fence);
      // Clear membership while the scan lease is still authoritative. If the
      // Worker crashes immediately afterwards, the unchanged checkpoint
      // safely replays the final page and reconstructs membership.
      await clearGoogleScanMembership(env.DB, uid, dataType, checkpoint.scanId!);
      if (!await checkpointFenceExists(env.DB, uid, checkpointDataType, checkpoint.scanId!, leaseOwner)) {
        throw new Error("sync_lease_lost");
      }
      if (options.targetedWindow) {
        const removed = await db.delete(googleHealthSyncCheckpoints).where(and(
          eq(googleHealthSyncCheckpoints.firebaseUid, uid),
          eq(googleHealthSyncCheckpoints.dataType, checkpointDataType),
          eq(googleHealthSyncCheckpoints.leaseOwner, leaseOwner),
          eq(googleHealthSyncCheckpoints.scanId, checkpoint.scanId!)
        )).returning();
        if (removed.length !== 1) throw new Error("sync_lease_lost");
      } else {
      const completed = await db.update(googleHealthSyncCheckpoints).set({
        highWatermarkAt: checkpoint.windowEndAt, scanId: null,
        windowStartAt: null, windowEndAt: null, pageToken: null,
        status: "idle", leaseOwner: null, leaseExpiresAt: null,
        consecutiveFailures: 0, nextAttemptAt: null, nextPollAt: now + STEADY_STATE_POLL_MS, lastSuccessAt: now,
        lastErrorCode: null, updatedAt: now,
      }).where(and(
        eq(googleHealthSyncCheckpoints.firebaseUid, uid),
        eq(googleHealthSyncCheckpoints.dataType, checkpointDataType),
        eq(googleHealthSyncCheckpoints.leaseOwner, leaseOwner),
        eq(googleHealthSyncCheckpoints.scanId, checkpoint.scanId!)
      )).returning();
      if (completed.length === 0) throw new Error("sync_lease_lost");
      }
      await db.update(googleHealthConnections).set({ lastSyncAt: now, updatedAt: now })
        .where(and(eq(googleHealthConnections.firebaseUid, uid), eq(googleHealthConnections.status, "connected")));
      return { dataType, status: "completed", pages, accepted, duplicates, deleted, quarantined };
    }

    await releaseLease(env.DB, uid, checkpointDataType, leaseOwner, now);
    return { dataType, status: "partial", pages, accepted, duplicates, deleted, quarantined };
  } catch (error) {
    const failure = classifyFailure(error);
    const failures = checkpoint.consecutiveFailures + 1;
    const retryDelay = failure.retryable
      ? failure.retryAfterMs ?? Math.min(60_000 * 2 ** Math.min(failures - 1, 5), 60 * 60 * 1000)
      : null;
    await db.update(googleHealthSyncCheckpoints).set({
      status: failure.retryable ? "retry_wait" : "blocked",
      leaseOwner: null, leaseExpiresAt: null, consecutiveFailures: failures,
      nextAttemptAt: retryDelay === null ? null : now + retryDelay,
      lastErrorCode: failure.code, updatedAt: now,
    }).where(and(
      eq(googleHealthSyncCheckpoints.firebaseUid, uid),
      eq(googleHealthSyncCheckpoints.dataType, checkpointDataType),
      eq(googleHealthSyncCheckpoints.leaseOwner, leaseOwner)
    ));
    return {
      dataType, status: failure.retryable ? "retry_wait" : "blocked",
      pages, accepted, duplicates, deleted, quarantined, errorCode: failure.code,
    };
  }
}

async function checkpointFenceExists(database: D1Database, uid: string, checkpointDataType: string,
  scanId: string, leaseOwner: string): Promise<boolean> {
  const row = await database.prepare(`SELECT 1 AS ok FROM google_health_sync_checkpoints
    WHERE firebase_uid=? AND data_type=? AND scan_id=? AND lease_owner=? LIMIT 1`)
    .bind(uid, checkpointDataType, scanId, leaseOwner).first<{ ok: number }>();
  return row?.ok === 1;
}

function isSessionDataType(dataType: GoogleHealthSyncDataType): dataType is "sleep" | "exercise" {
  return dataType === "sleep" || dataType === "exercise";
}

function sessionIsInPhysicalWindow(dataType: "sleep" | "exercise", raw: unknown, startAt: number, endAt: number): boolean {
  if (!raw || typeof raw !== "object") throw new GoogleHealthMappingError(`invalid_${dataType}`);
  const session = (raw as Record<string, unknown>)[dataType];
  if (!session || typeof session !== "object") throw new GoogleHealthMappingError(`invalid_${dataType}`);
  const interval = (session as { interval?: unknown }).interval;
  if (!interval || typeof interval !== "object") throw new GoogleHealthMappingError(`invalid_${dataType}`);
  const end = Date.parse(String((interval as { endTime?: unknown }).endTime ?? ""));
  if (!Number.isFinite(end)) throw new GoogleHealthMappingError(`invalid_${dataType}_interval`);
  return end >= startAt && end < endAt;
}

async function releaseLease(database: D1Database, uid: string, dataType: string, owner: string, now: number) {
  await drizzle(database).update(googleHealthSyncCheckpoints).set({
    status: "idle", leaseOwner: null, leaseExpiresAt: null, nextPollAt: now + 1, updatedAt: now,
  }).where(and(
    eq(googleHealthSyncCheckpoints.firebaseUid, uid),
    eq(googleHealthSyncCheckpoints.dataType, dataType),
    eq(googleHealthSyncCheckpoints.leaseOwner, owner)
  ));
}

export async function ensureGoogleHealthSyncCheckpoints(
  database: D1Database,
  uid: string,
  now = Date.now()
): Promise<void> {
  const db = drizzle(database);
  for (const dataType of GOOGLE_HEALTH_SYNC_DATA_TYPES) {
    await db.insert(googleHealthSyncCheckpoints).values({
      firebaseUid: uid, dataType, status: "idle", consecutiveFailures: 0,
      nextPollAt: now, updatedAt: now,
    }).onConflictDoNothing();
  }
}

/**
 * Fair cron driver: seeds a bounded number of connections, then gives each
 * due checkpoint one page before any checkpoint can receive another turn.
 */
export async function runGoogleHealthSyncSweep(
  env: Env,
  options: { now?: number; maxJobs?: number; concurrency?: number } = {}
): Promise<GoogleHealthSyncResult[]> {
  const now = options.now ?? Date.now();
  const maxJobs = Math.min(Math.max(options.maxJobs ?? 16, 1), 32);
  const concurrency = Math.min(Math.max(options.concurrency ?? 4, 1), 8);
  const officialPlaceholders = GOOGLE_HEALTH_SYNC_DATA_TYPES.map(() => "?").join(",");
  const unseeded = await env.DB.prepare(`
    SELECT connection.firebase_uid AS firebaseUid
    FROM google_health_connections AS connection
    WHERE connection.status = 'connected'
      AND (
        SELECT COUNT(*) FROM google_health_sync_checkpoints AS checkpoint
        WHERE checkpoint.firebase_uid = connection.firebase_uid
          AND checkpoint.data_type IN (${officialPlaceholders})
      ) < ?
    ORDER BY connection.updated_at ASC, connection.firebase_uid ASC
    LIMIT 50
  `).bind(...GOOGLE_HEALTH_SYNC_DATA_TYPES, GOOGLE_HEALTH_SYNC_DATA_TYPES.length).all<{ firebaseUid: string }>();
  for (const row of unseeded.results) await ensureGoogleHealthSyncCheckpoints(env.DB, row.firebaseUid, now);

  const due = await env.DB.prepare(`WITH eligible AS (
    SELECT checkpoint.firebase_uid AS firebaseUid, checkpoint.data_type AS dataType,
      checkpoint.last_success_at AS lastSuccessAt, checkpoint.next_poll_at AS nextPollAt,
      checkpoint.updated_at AS updatedAt, connection.updated_at AS connectionUpdatedAt,
      ROW_NUMBER() OVER (PARTITION BY checkpoint.firebase_uid ORDER BY
        CASE WHEN checkpoint.last_success_at IS NULL THEN 0 ELSE 1 END ASC,
        COALESCE(checkpoint.next_poll_at, 0) ASC, checkpoint.updated_at ASC, checkpoint.data_type ASC
      ) AS userTurn
    FROM google_health_sync_checkpoints AS checkpoint
    JOIN google_health_connections AS connection
      ON connection.firebase_uid = checkpoint.firebase_uid
    WHERE connection.status = 'connected'
      AND checkpoint.data_type IN (${officialPlaceholders})
      AND checkpoint.status IN ('idle', 'retry_wait', 'running')
      AND (checkpoint.lease_expires_at IS NULL OR checkpoint.lease_expires_at <= ?)
      AND (checkpoint.next_attempt_at IS NULL OR checkpoint.next_attempt_at <= ?)
      AND (checkpoint.next_poll_at IS NULL OR checkpoint.next_poll_at <= ?)
  ) SELECT firebaseUid,dataType FROM eligible
    ORDER BY userTurn ASC,
      CASE WHEN lastSuccessAt IS NULL THEN 0 ELSE 1 END ASC,
      connectionUpdatedAt ASC, COALESCE(nextPollAt, 0) ASC, updatedAt ASC, firebaseUid ASC, dataType ASC
    LIMIT ?
  `).bind(...GOOGLE_HEALTH_SYNC_DATA_TYPES, now, now, now, maxJobs).all<{ firebaseUid: string; dataType: GoogleHealthSyncDataType }>();
  return mapBounded(due.results.filter((job) => GOOGLE_HEALTH_SYNC_DATA_TYPES.includes(job.dataType)), concurrency, async (job) => {
    if (await hasActiveDeletion(env, job.firebaseUid)) return null;
    return syncGoogleHealthDataType(env, job.firebaseUid, job.dataType, { maxPages: 1, backfillDays: 42, now });
  }).then((items) => items.filter((item): item is GoogleHealthSyncResult => item !== null));
}

async function mapBounded<T, R>(items: T[], concurrency: number, operation: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await operation(items[index]);
    }
  }));
  return results;
}

function classifyFailure(error: unknown): { code: string; retryable: boolean; retryAfterMs: number | null } {
  if (error instanceof GoogleHealthApiError) {
    return { code: error.code, retryable: error.retryable, retryAfterMs: error.retryAfterMs };
  }
  if (error instanceof GoogleConnectionUnavailableError) {
    return { code: error.code, retryable: error.code === "refresh_failed", retryAfterMs: null };
  }
  if (error instanceof GoogleHealthMappingError) {
    return { code: error.code, retryable: false, retryAfterMs: null };
  }
  if (error instanceof GoogleSyncFenceLostError) {
    return { code: "sync_fence_lost", retryable: false, retryAfterMs: null };
  }
  if (error instanceof Error && error.message === "sync_lease_lost") {
    return { code: "sync_lease_lost", retryable: true, retryAfterMs: null };
  }
  return { code: "sync_failed", retryable: false, retryAfterMs: null };
}

function empty(dataType: GoogleHealthSyncDataType, status: "busy"): GoogleHealthSyncResult {
  return { dataType, status, pages: 0, accepted: 0, duplicates: 0, deleted: 0, quarantined: 0 };
}

async function quarantineGooglePoint(database: D1Database, uid: string, dataType: GoogleHealthSyncDataType,
  scanId: string, pageToken: string | null, raw: unknown, errorCode: string, now: number): Promise<void> {
  const canonical = JSON.stringify(raw);
  const digestBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  const digest = [...digestBytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const pointName = raw && typeof raw === "object" && typeof (raw as { name?: unknown }).name === "string"
    ? (raw as { name: string }).name.slice(0, 256) : null;
  await database.prepare(`
    INSERT INTO google_health_sync_quarantine
      (id,firebase_uid,data_type,scan_id,page_token,point_name,error_code,payload_digest,first_seen_at,last_seen_at,occurrence_count)
    VALUES(?,?,?,?,?,?,?,?,?,?,1)
    ON CONFLICT(firebase_uid,data_type,payload_digest) DO UPDATE SET
      scan_id=excluded.scan_id, page_token=excluded.page_token,
      last_seen_at=excluded.last_seen_at, occurrence_count=occurrence_count+1, error_code=excluded.error_code
  `).bind(crypto.randomUUID(), uid, dataType, scanId, pageToken, pointName, errorCode, digest, now, now).run();
}
