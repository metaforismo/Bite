import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { drizzle } from "drizzle-orm/d1";
import { and, asc, eq, gt, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { healthObservations, users } from "../db/schema";
import {
  observationDigest,
  validateHealthObservation,
  type HealthObservationInput,
} from "../health/observations";
import type { AppBindings } from "../types";
import { hasActiveDeletion } from "../privacy/barrier";

const router = new Hono<AppBindings>();
const MAX_CLIENT_OBSERVATIONS_PER_USER = 500_000;
const BatchBody = z.object({ observations: z.array(z.unknown()).min(1).max(100) }).strict();
const ExportQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(250),
  afterIngestedAt: z.coerce.number().int().nonnegative().optional(),
  afterId: z.string().min(1).max(128).optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.afterIngestedAt === undefined) !== (value.afterId === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "cursor_fields_must_be_paired" });
  }
});

router.use("/health-observations", bodyLimit({
  maxSize: 1024 * 1024,
  onError: (c) => c.json({ error: "request_body_too_large" }, 413),
}));

router.get("/health-observations/export", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const parsed = ExportQuery.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  const cursor = parsed.data.afterIngestedAt === undefined ? undefined : or(
    gt(healthObservations.ingestedAt, parsed.data.afterIngestedAt),
    and(
      eq(healthObservations.ingestedAt, parsed.data.afterIngestedAt),
      gt(healthObservations.id, parsed.data.afterId!)
    )
  );
  const rows = await drizzle(c.env.DB).select().from(healthObservations).where(and(
    eq(healthObservations.firebaseUid, uid),
    cursor
  )).orderBy(asc(healthObservations.ingestedAt), asc(healthObservations.id))
    .limit(parsed.data.limit + 1);
  const hasMore = rows.length > parsed.data.limit;
  const page = rows.slice(0, parsed.data.limit).map((row) => ({
    ...row,
    firebaseUid: undefined,
    qualityFlags: parseQualityFlags(row.qualityFlagsJSON),
    qualityFlagsJSON: undefined,
  }));
  const last = page.at(-1);
  c.header("Cache-Control", "private, no-store");
  return c.json({
    schemaVersion: 1,
    observations: page,
    nextCursor: hasMore && last ? { afterIngestedAt: last.ingestedAt, afterId: last.id } : null,
  });
});

router.post("/health-observations", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const body = BatchBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

  const now = Date.now();
  const candidates: Array<{ index: number; value: HealthObservationInput; digest: string; key: string }> = [];
  const results: Array<Record<string, unknown>> = [];
  for (const [index, raw] of body.data.observations.entries()) {
    const parsed = validateHealthObservation(raw, now);
    if (!parsed.success) {
      results.push({ index, status: "invalid", issues: parsed.error.issues });
      continue;
    }
    if (parsed.data.provider !== "apple_health") {
      results.push({ index, status: "invalid", issues: [{ path: ["provider"], message: "provider_managed_server_side" }] });
      continue;
    }
    const digest = await observationDigest(parsed.data);
    const key = revisionKey(parsed.data.provider, parsed.data.externalId, parsed.data.providerField, parsed.data.revision);
    candidates.push({ index, value: parsed.data, digest, key });
  }

  const db = drizzle(c.env.DB);
  if (await hasActiveDeletion(c.env, uid)) {
    return c.json({ error: "account_deletion_in_progress" }, 409);
  }
  await db.insert(users).values({ firebaseUid: uid, createdAt: now }).onConflictDoNothing();
  if (candidates.length > 0) {
    const count = await c.env.DB.prepare(
      "SELECT COUNT(*) AS count FROM health_observations WHERE firebase_uid = ?"
    ).bind(uid).first<{ count: number }>();
    if ((count?.count ?? 0) + candidates.length > MAX_CLIENT_OBSERVATIONS_PER_USER) {
      return c.json({ error: "health_observation_quota_exceeded" }, 413);
    }
  }
  const externalIds = [...new Set(candidates.map((candidate) => candidate.value.externalId))];
  const existingRows = externalIds.length === 0 ? [] : await db
    .select({
      provider: healthObservations.provider,
      externalId: healthObservations.externalId,
      providerField: healthObservations.providerField,
      revision: healthObservations.revision,
      payloadDigest: healthObservations.payloadDigest,
    })
    .from(healthObservations)
    .where(and(
      eq(healthObservations.firebaseUid, uid),
      inArray(healthObservations.externalId, externalIds)
    ));
  const known = new Map(existingRows.map((row) => [
    revisionKey(row.provider, row.externalId, row.providerField, row.revision), row.payloadDigest,
  ]));

  for (const candidate of candidates) {
    if (await hasActiveDeletion(c.env, uid)) {
      return c.json({ error: "account_deletion_in_progress" }, 409);
    }
    const knownDigest = known.get(candidate.key);
    if (knownDigest !== undefined) {
      results.push({
        index: candidate.index,
        status: knownDigest === candidate.digest ? "duplicate" : "conflict",
      });
      continue;
    }

    const value = candidate.value;
    const inserted = await db.insert(healthObservations).values({
      id: crypto.randomUUID(),
      firebaseUid: uid,
      provider: value.provider,
      sourceFamily: value.sourceFamily,
      sourceOriginId: value.sourceOriginId,
      sourceApp: value.sourceApp,
      deviceModel: value.deviceModel,
      recordingMethod: value.recordingMethod,
      providerField: value.providerField,
      measurementProtocol: value.measurementProtocol,
      measurementWindowSeconds: value.measurementWindowSeconds,
      physiologicalContext: value.physiologicalContext,
      providerAlgorithmVersion: value.providerAlgorithmVersion,
      externalId: value.externalId,
      revision: value.revision,
      metric: value.metric,
      statistic: value.statistic,
      value: value.value,
      unit: value.unit,
      granularity: value.granularity,
      physicalStartAt: value.physicalStartAt,
      physicalEndAt: value.physicalEndAt,
      timeZoneStartId: value.timeZoneStartId,
      timeZoneEndId: value.timeZoneEndId,
      localOffsetStartMinutes: value.localOffsetStartMinutes,
      localOffsetEndMinutes: value.localOffsetEndMinutes,
      civilDate: value.civilDate,
      capturedAt: value.capturedAt,
      syncedAt: value.syncedAt,
      ingestedAt: now,
      sampleCount: value.sampleCount,
      expectedSampleCount: value.expectedSampleCount,
      missingReason: value.missingReason,
      deleted: value.deleted,
      qualityFlagsJSON: JSON.stringify(value.qualityFlags),
      payloadDigest: candidate.digest,
    }).onConflictDoNothing().returning({ digest: healthObservations.payloadDigest });

    if (inserted.length > 0) {
      known.set(candidate.key, candidate.digest);
      results.push({ index: candidate.index, status: "accepted" });
      continue;
    }
    // A concurrent ingestion won the revision key after the initial read.
    const raced = (await db.select({ digest: healthObservations.payloadDigest })
      .from(healthObservations)
      .where(and(
        eq(healthObservations.firebaseUid, uid),
        eq(healthObservations.provider, value.provider),
        eq(healthObservations.externalId, value.externalId),
        eq(healthObservations.providerField, value.providerField),
        eq(healthObservations.revision, value.revision)
      )).limit(1))[0];
    results.push({
      index: candidate.index,
      status: raced?.digest === candidate.digest ? "duplicate" : "conflict",
    });
  }

  results.sort((a, b) => Number(a.index) - Number(b.index));
  const count = (status: string) => results.filter((result) => result.status === status).length;
  return c.json({
    accepted: count("accepted"),
    duplicates: count("duplicate"),
    conflicts: count("conflict"),
    invalid: count("invalid"),
    results,
  });
});

function revisionKey(provider: string, externalId: string, providerField: string, revision: number): string {
  return `${provider}\u0000${externalId}\u0000${providerField}\u0000${revision}`;
}

function parseQualityFlags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

export default router;
