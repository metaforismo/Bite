import { Hono } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { healthObservations, users } from "../db/schema";
import {
  observationDigest,
  validateHealthObservation,
  type HealthObservationInput,
} from "../health/observations";
import type { AppBindings } from "../types";

const router = new Hono<AppBindings>();
const BatchBody = z.object({ observations: z.array(z.unknown()).min(1).max(100) }).strict();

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
    const digest = await observationDigest(parsed.data);
    const key = revisionKey(parsed.data.provider, parsed.data.externalId, parsed.data.providerField, parsed.data.revision);
    candidates.push({ index, value: parsed.data, digest, key });
  }

  const db = drizzle(c.env.DB);
  await db.insert(users).values({ firebaseUid: uid, createdAt: now }).onConflictDoNothing();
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

export default router;
