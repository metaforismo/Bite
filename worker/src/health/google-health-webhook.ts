import { z } from "zod";
import { GOOGLE_HEALTH_SYNC_DATA_TYPES, type GoogleHealthSyncDataType } from "./google-health-api";
import { syncGoogleHealthDataType } from "./google-health-sync";
import type { Env } from "../types";
import { hasActiveDeletion } from "../privacy/barrier";

const Timestamp = z.string().datetime({ offset: true });
const Notification = z.object({ data: z.object({
  version: z.literal("1"),
  clientProvidedSubscriptionName: z.string().min(1).max(512),
  healthUserId: z.string().min(1).max(512),
  operation: z.enum(["UPSERT", "DELETE"]),
  dataType: z.string().min(1).max(128),
  intervals: z.array(z.object({
    physicalTimeInterval: z.object({ startTime: Timestamp, endTime: Timestamp }).optional(),
  }).passthrough()).min(1).max(1_000),
}).strict() }).strict();

const LEASE_MS = 10 * 60_000;
const MAX_ATTEMPTS = 20;
const CLEANUP_LEASE_MS = 60_000;
let cleanupClaimHook: ((database: D1Database, uid: string, checkpointKey: string) => Promise<void>) | null = null;

export function __setGoogleHealthWebhookCleanupClaimHookForTests(
  hook: ((database: D1Database, uid: string, checkpointKey: string) => Promise<void>) | null
): void { cleanupClaimHook = hook; }

export type WebhookEnqueueResult = "accepted" | "duplicate" | "unknown_user" | "unsupported_data_type";

export async function enqueueGoogleHealthWebhook(
  env: Env, decoded: unknown, deliveryDigest: string, now = Date.now()
): Promise<WebhookEnqueueResult> {
  const notification = Notification.parse(decoded).data;
  if (!GOOGLE_HEALTH_SYNC_DATA_TYPES.includes(notification.dataType as GoogleHealthSyncDataType)) {
    return "unsupported_data_type";
  }
  const owner = await env.DB.prepare(`
    SELECT firebase_uid AS firebaseUid FROM google_health_connections
     WHERE health_user_id = ?1 AND status = 'connected' LIMIT 1
  `).bind(notification.healthUserId).first<{ firebaseUid: string }>();
  // Still acknowledge valid notifications for revoked/unknown identities. This
  // prevents retries and does not reveal whether a health user is linked.
  if (!owner) return "unknown_user";
  if (await hasActiveDeletion(env, owner.firebaseUid)) return "unknown_user";
  const physical = notification.intervals.flatMap((interval) => interval.physicalTimeInterval ? [{
    start: Date.parse(interval.physicalTimeInterval.startTime),
    end: Date.parse(interval.physicalTimeInterval.endTime),
  }] : []);
  if (physical.some((interval) => !Number.isFinite(interval.start) || !Number.isFinite(interval.end)
    || interval.start >= interval.end)) throw new Error("invalid_webhook_interval");
  const windowStart = physical.length ? Math.min(...physical.map((interval) => interval.start)) : null;
  const windowEnd = physical.length ? Math.max(...physical.map((interval) => interval.end)) : null;
  const subscriptionNameDigest = await sha256(notification.clientProvidedSubscriptionName);
  const inserted = await env.DB.prepare(`
    INSERT INTO google_health_webhook_inbox
      (id,firebase_uid,delivery_digest,subscription_name_digest,data_type,operation,
       window_start_at,window_end_at,status,attempt_count,next_attempt_at,received_at)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'pending',0,?9,?9)
    ON CONFLICT(delivery_digest) DO NOTHING
  `).bind(crypto.randomUUID(), owner.firebaseUid, deliveryDigest, subscriptionNameDigest,
    notification.dataType, notification.operation, windowStart, windowEnd, now).run();
  return (inserted.meta.changes ?? 0) === 1 ? "accepted" : "duplicate";
}

export async function runGoogleHealthWebhookInbox(env: Env, options: { now?: number; limit?: number; concurrency?: number } = {}): Promise<void> {
  const now = options.now ?? Date.now();
  const concurrency = Math.min(Math.max(options.concurrency ?? 4, 1), 8);
  await cleanupDeadLetterRepairs(env, now);
  const due = await env.DB.prepare(`
    SELECT id FROM google_health_webhook_inbox
     WHERE status IN ('pending','retry','processing') AND next_attempt_at <= ?1
       AND (lease_expires_at IS NULL OR lease_expires_at <= ?1)
     ORDER BY received_at ASC LIMIT ?2
  `).bind(now, Math.min(Math.max(options.limit ?? 16, 1), 32)).all<{ id: string }>();
  const rows = due.results ?? [];
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
    while (cursor < rows.length) await drainOne(env, rows[cursor++].id, now);
  }));
}

async function drainOne(env: Env, id: string, now: number): Promise<void> {
  const owner = crypto.randomUUID();
  const item = await env.DB.prepare(`
    UPDATE google_health_webhook_inbox SET status='processing',lease_owner=?2,lease_expires_at=?3
     WHERE id=?1 AND status IN ('pending','retry','processing') AND next_attempt_at<=?4
       AND (lease_expires_at IS NULL OR lease_expires_at<=?4)
    RETURNING firebase_uid,data_type,window_start_at,window_end_at,attempt_count
  `).bind(id, owner, now + LEASE_MS, now).first<{
    firebase_uid: string; data_type: GoogleHealthSyncDataType; window_start_at: number | null;
    window_end_at: number | null; attempt_count: number;
  }>();
  if (!item) return;
  try {
    if (await hasActiveDeletion(env, item.firebase_uid)) {
      await cleanupRepairCheckpoint(env.DB, item.firebase_uid, `webhook:${id}`, now);
      await env.DB.prepare("DELETE FROM google_health_webhook_inbox WHERE id=?1 AND lease_owner=?2").bind(id, owner).run();
      return;
    }
    if (!GOOGLE_HEALTH_SYNC_DATA_TYPES.includes(item.data_type)) throw new Error("unsupported_data_type");
    if (item.window_start_at === null || item.window_end_at === null) throw new Error("webhook_interval_missing");
    const result = await syncGoogleHealthDataType(env, item.firebase_uid, item.data_type, {
      maxPages: 10, backfillDays: 42, now,
      targetedWindow: {
        startAt: item.window_start_at,
        endAt: item.window_end_at,
        checkpointKey: `webhook:${id}`,
      },
    });
    if (result.status !== "completed") throw new Error(result.errorCode ?? `sync_${result.status}`);
    await env.DB.prepare(`
      UPDATE google_health_webhook_inbox SET status='complete',completed_at=?3,
        lease_owner=NULL,lease_expires_at=NULL,error_code=NULL WHERE id=?1 AND lease_owner=?2
    `).bind(id, owner, Date.now()).run();
  } catch (error) {
    const attempts = item.attempt_count + 1;
    const terminal = attempts >= MAX_ATTEMPTS || error instanceof Error && error.message === "unsupported_data_type";
    const code = error instanceof Error && ["sync_busy", "unsupported_data_type"].includes(error.message)
      ? error.message : "webhook_reconciliation_failed";
    const delay = Math.min(60 * 60_000, 1_000 * 2 ** Math.min(attempts, 10));
    await env.DB.prepare(`
      UPDATE google_health_webhook_inbox SET status=?3,attempt_count=?4,next_attempt_at=?5,
        lease_owner=NULL,lease_expires_at=NULL,error_code=?6 WHERE id=?1 AND lease_owner=?2
    `).bind(id, owner, terminal ? "dead_letter" : "retry", attempts, now + delay, code).run();
    if (terminal) await cleanupRepairCheckpoint(env.DB, item.firebase_uid, `webhook:${id}`, now);
  }
}

async function cleanupDeadLetterRepairs(env: Env, now: number): Promise<void> {
  const rows = await env.DB.prepare(`SELECT id,firebase_uid AS firebaseUid
    FROM google_health_webhook_inbox WHERE status='dead_letter' ORDER BY received_at LIMIT 32`)
    .all<{ id: string; firebaseUid: string }>();
  for (const row of rows.results ?? []) {
    await cleanupRepairCheckpoint(env.DB, row.firebaseUid, `webhook:${row.id}`, now);
  }
}

async function cleanupRepairCheckpoint(database: D1Database, uid: string, checkpointKey: string, now: number): Promise<void> {
  const cleanupOwner = `cleanup:${crypto.randomUUID()}`;
  const checkpoint = await database.prepare(`UPDATE google_health_sync_checkpoints
    SET lease_owner=?,lease_expires_at=? WHERE firebase_uid=? AND data_type=?
      AND (lease_expires_at IS NULL OR lease_expires_at<=?)
    RETURNING scan_id AS scanId`).bind(cleanupOwner, now + CLEANUP_LEASE_MS, uid, checkpointKey, now)
    .first<{ scanId: string | null }>();
  if (!checkpoint) return;
  if (cleanupClaimHook) await cleanupClaimHook(database, uid, checkpointKey);
  const statements: D1PreparedStatement[] = [];
  if (checkpoint.scanId) statements.push(database.prepare(`DELETE FROM google_health_sync_seen
    WHERE firebase_uid=? AND scan_id=? AND EXISTS (
      SELECT 1 FROM google_health_sync_checkpoints WHERE firebase_uid=? AND data_type=?
        AND scan_id=? AND lease_owner=? AND lease_expires_at>?
    )`).bind(uid, checkpoint.scanId, uid, checkpointKey, checkpoint.scanId, cleanupOwner, now));
  statements.push(database.prepare(`DELETE FROM google_health_sync_checkpoints
    WHERE firebase_uid=? AND data_type=? AND scan_id IS ? AND lease_owner=? AND lease_expires_at>?`)
    .bind(uid, checkpointKey, checkpoint.scanId, cleanupOwner, now));
  await database.batch(statements);
}

async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
