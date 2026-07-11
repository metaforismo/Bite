import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { googleHealthSyncSeen, healthObservations, users } from "../db/schema";
import { validateHealthObservation, type HealthObservationInput } from "./observations";
import type { GoogleHealthSyncDataType } from "./google-health-api";

const providerFieldsByType: Record<GoogleHealthSyncDataType, string[]> = {
  steps: ["steps.count"],
  "heart-rate": ["heartRate.beatsPerMinute"],
  weight: ["weight.weightGrams"],
  "body-fat": ["bodyFat.percentage"],
  sleep: ["sleep.summary.minutesAsleep", "sleep.stages.awake", "sleep.stages.light", "sleep.stages.deep", "sleep.stages.rem", "sleep.stages.asleep", "sleep.stages.restless"],
  "daily-resting-heart-rate": [],
  "daily-heart-rate-variability": [],
  "heart-rate-variability": ["heartRateVariability.rootMeanSquareOfSuccessiveDifferencesMilliseconds", "heartRateVariability.standardDeviationMilliseconds"],
  "oxygen-saturation": ["oxygenSaturation.percentage"],
  "daily-oxygen-saturation": [],
  "respiratory-rate-sleep-summary": ["respiratoryRateSleepSummary.fullSleepStats.breathsPerMinute", "respiratoryRateSleepSummary.deepSleepStats.breathsPerMinute", "respiratoryRateSleepSummary.lightSleepStats.breathsPerMinute", "respiratoryRateSleepSummary.remSleepStats.breathsPerMinute"],
  "daily-respiratory-rate": [], "daily-sleep-temperature-derivations": [],
  "run-vo2-max": ["runVo2Max.runVo2Max"], "vo2-max": ["vo2Max.vo2Max"], "daily-vo2-max": [],
  "core-body-temperature": ["coreBodyTemperature.temperatureCelsius"],
  "active-energy-burned": ["activeEnergyBurned.kcal"],
  "active-minutes": ["activeMinutes.activeMinutesByActivityLevel.activity_level_unspecified", "activeMinutes.activeMinutesByActivityLevel.light", "activeMinutes.activeMinutesByActivityLevel.moderate", "activeMinutes.activeMinutesByActivityLevel.vigorous"],
  "sedentary-period": ["sedentaryPeriod.interval"],
  exercise: ["exercise.interval.elapsedDuration"],
  distance: ["distance.millimeters"], altitude: ["altitude.gainMillimeters"],
  "active-zone-minutes": ["activeZoneMinutes.activeZoneMinutes"],
  "time-in-heart-rate-zone": ["timeInHeartRateZone.interval"],
  "activity-level": ["activityLevel.interval"], "swim-lengths-data": ["swimLengthsData.strokeCount"],
};

export interface GoogleObservationWriteResult {
  accepted: number;
  duplicates: number;
}

export interface GoogleSyncFence {
  dataType: GoogleHealthSyncDataType;
  /** Dedicated repair checkpoints use an opaque key and never replace polling state. */
  checkpointDataType?: string;
  scanId: string;
  leaseOwner: string;
}

export class GoogleSyncFenceLostError extends Error {
  constructor() {
    super("sync_fence_lost");
    this.name = "GoogleSyncFenceLostError";
  }
}

export async function persistGoogleObservations(
  database: D1Database,
  uid: string,
  candidates: HealthObservationInput[],
  ingestedAt: number,
  fence: GoogleSyncFence
): Promise<GoogleObservationWriteResult> {
  const db = drizzle(database);
  await db.insert(users).values({ firebaseUid: uid, createdAt: ingestedAt }).onConflictDoNothing();
  const result = { accepted: 0, duplicates: 0 };
  if (candidates.length === 0) return result;

  const externalIds = [...new Set(candidates.map((candidate) => candidate.externalId))];
  const existing: Array<{ externalId: string; providerField: string; revision: number; payloadDigest: string }> = [];
  for (const ids of chunks(externalIds, 80)) {
    existing.push(...await db.select({
      externalId: healthObservations.externalId,
      providerField: healthObservations.providerField,
      revision: healthObservations.revision,
      payloadDigest: healthObservations.payloadDigest,
    }).from(healthObservations).where(and(
      eq(healthObservations.firebaseUid, uid),
      eq(healthObservations.provider, "google_health"),
      inArray(healthObservations.externalId, ids)
    )));
  }
  const latest = new Map<string, { revision: number; payloadDigest: string }>();
  for (const row of existing) {
    const key = chainKey(row.externalId, row.providerField);
    const current = latest.get(key);
    if (!current || row.revision > current.revision) latest.set(key, row);
  }

  const planned: Array<{ value: HealthObservationInput; digest: string }> = [];
  for (const candidate of candidates) {
    const key = chainKey(candidate.externalId, candidate.providerField);
    const current = latest.get(key);
    const sameRevision = { ...candidate, revision: current?.revision ?? 0 };
    const sameDigest = await googleContentDigest(sameRevision);
    if (current?.payloadDigest === sameDigest) {
      result.duplicates += 1;
      continue;
    }
    const next = { ...candidate, revision: current ? current.revision + 1 : 0 };
    const validated = validateHealthObservation(next, ingestedAt);
    if (!validated.success) throw new Error("invalid_google_observation");
    const digest = await googleContentDigest(validated.data);
    planned.push({ value: validated.data, digest });
    latest.set(key, { revision: validated.data.revision, payloadDigest: digest });
  }

  for (const batch of chunks(planned, 25)) {
    const insertedKeys = await insertFencedObservations(database, uid, batch, ingestedAt, fence);
    result.accepted += insertedKeys.size;
    for (const item of batch) {
      if (insertedKeys.has(revisionKey(item.value.externalId, item.value.providerField, item.value.revision))) continue;
      if (!await hasGoogleSyncFence(database, uid, fence)) throw new GoogleSyncFenceLostError();
      const status = await persistOne(database, uid, item.value, ingestedAt, fence, 0);
      result[status] += 1;
    }
  }
  return result;
}

export async function recordGoogleScanMembership(
  database: D1Database,
  uid: string,
  dataType: GoogleHealthSyncDataType,
  scanId: string,
  observations: Array<{ externalId: string; providerField: string }>,
  fence: GoogleSyncFence
): Promise<void> {
  if (observations.length === 0) return;
  for (const batch of chunks(observations, 100)) {
    const statements = batch.map((observation) => database.prepare(`
      INSERT INTO google_health_sync_seen
        (firebase_uid, data_type, scan_id, external_id, provider_field)
      SELECT ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM google_health_connections
        WHERE firebase_uid = ? AND status = 'connected'
      ) AND EXISTS (
        SELECT 1 FROM google_health_sync_checkpoints
        WHERE firebase_uid = ? AND data_type = ? AND scan_id = ? AND lease_owner = ?
      )
      ON CONFLICT DO NOTHING
    `).bind(
      uid, dataType, scanId, observation.externalId, observation.providerField,
      uid, uid, fence.checkpointDataType ?? fence.dataType, fence.scanId, fence.leaseOwner
    ));
    await database.batch(statements);
    if (!await hasGoogleSyncFence(database, uid, fence)) throw new GoogleSyncFenceLostError();
  }
}

/**
 * A deletion is inferred only after a complete authoritative fixed-window
 * list scan. Google webhook DELETE also means "refetch this interval"; it is
 * never treated as a point tombstone directly.
 */
export async function tombstoneAbsentGoogleObservations(
  database: D1Database,
  uid: string,
  dataType: GoogleHealthSyncDataType,
  scanId: string,
  windowStartAt: number,
  windowEndAt: number,
  now: number,
  fence: GoogleSyncFence
): Promise<number> {
  const db = drizzle(database);
  const seenRows = await db.select({
    externalId: googleHealthSyncSeen.externalId,
    providerField: googleHealthSyncSeen.providerField,
  }).from(googleHealthSyncSeen).where(and(
    eq(googleHealthSyncSeen.firebaseUid, uid),
    eq(googleHealthSyncSeen.dataType, dataType),
    eq(googleHealthSyncSeen.scanId, scanId)
  ));
  const seen = new Set(seenRows.map((row) => chainKey(row.externalId, row.providerField)));
  const windowField = dataType === "sleep" || dataType === "exercise"
    ? sql<number>`COALESCE(${healthObservations.providerSessionEndAt}, ${healthObservations.physicalEndAt})`
    : sql<number>`${healthObservations.physicalStartAt}`;
  const rows = await db.select().from(healthObservations).where(and(
    eq(healthObservations.firebaseUid, uid),
    eq(healthObservations.provider, "google_health"),
    inArray(healthObservations.providerField, providerFieldsByType[dataType]),
    gte(windowField, windowStartAt),
    lt(windowField, windowEndAt)
  ));
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const key = chainKey(row.externalId, row.providerField);
    const current = latest.get(key);
    if (!current || row.revision > current.revision) latest.set(key, row);
  }
  const tombstones: HealthObservationInput[] = [];
  for (const [key, row] of latest) {
    if (seen.has(key) || row.deleted) continue;
    tombstones.push(rowToObservation(row, now));
  }
  return (await persistGoogleObservations(database, uid, tombstones, now, fence)).accepted;
}

export async function clearGoogleScanMembership(
  database: D1Database,
  uid: string,
  dataType: GoogleHealthSyncDataType,
  scanId: string
): Promise<void> {
  await drizzle(database).delete(googleHealthSyncSeen).where(and(
    eq(googleHealthSyncSeen.firebaseUid, uid),
    eq(googleHealthSyncSeen.dataType, dataType),
    eq(googleHealthSyncSeen.scanId, scanId)
  ));
}

async function persistOne(
  database: D1Database,
  uid: string,
  candidate: HealthObservationInput,
  ingestedAt: number,
  fence: GoogleSyncFence,
  raceAttempt: number
): Promise<"accepted" | "duplicates"> {
  const db = drizzle(database);
  const latest = (await db.select({
    revision: healthObservations.revision,
    payloadDigest: healthObservations.payloadDigest,
  }).from(healthObservations).where(and(
    eq(healthObservations.firebaseUid, uid),
    eq(healthObservations.provider, "google_health"),
    eq(healthObservations.externalId, candidate.externalId),
    eq(healthObservations.providerField, candidate.providerField)
  )).orderBy(desc(healthObservations.revision)).limit(1))[0];
  const sameRevision = { ...candidate, revision: latest?.revision ?? 0 };
  const sameDigest = await googleContentDigest(sameRevision);
  if (latest?.payloadDigest === sameDigest) return "duplicates";
  const next = { ...candidate, revision: latest ? latest.revision + 1 : 0 };
  const validated = validateHealthObservation(next, ingestedAt);
  if (!validated.success) throw new Error("invalid_google_observation");
  const digest = await googleContentDigest(validated.data);
  const inserted = await insertFencedObservations(database, uid, [{ value: validated.data, digest }], ingestedAt, fence);
  if (inserted.size > 0) return "accepted";
  if (!await hasGoogleSyncFence(database, uid, fence)) throw new GoogleSyncFenceLostError();
  if (raceAttempt >= 2) throw new Error("google_observation_revision_race");
  return persistOne(database, uid, candidate, ingestedAt, fence, raceAttempt + 1);
}

async function insertFencedObservations(
  database: D1Database,
  uid: string,
  items: Array<{ value: HealthObservationInput; digest: string }>,
  ingestedAt: number,
  fence: GoogleSyncFence
): Promise<Set<string>> {
  if (items.length === 0) return new Set();
  const statements = items.map(({ value, digest }) => {
    const row = observationRow(uid, value, ingestedAt, digest);
    return database.prepare(`
      INSERT INTO health_observations (
        id, firebase_uid, provider, source_family, source_origin_id, source_app,
        device_model, recording_method, provider_field, measurement_protocol,
        measurement_window_seconds, physiological_context, provider_algorithm_version,
        external_id, revision, metric, statistic, value, unit, granularity,
        physical_start_at, physical_end_at, provider_session_end_at, time_zone_start_id, time_zone_end_id,
        local_offset_start_minutes, local_offset_end_minutes, civil_date, captured_at,
        synced_at, ingested_at, sample_count, expected_sample_count, missing_reason,
        deleted, quality_flags_json, provider_metadata_json, payload_digest
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM google_health_connections
        WHERE firebase_uid = ? AND status = 'connected'
      ) AND EXISTS (
        SELECT 1 FROM google_health_sync_checkpoints
        WHERE firebase_uid = ? AND data_type = ? AND scan_id = ? AND lease_owner = ?
      )
      ON CONFLICT DO NOTHING
    `).bind(
      row.id, row.firebaseUid, row.provider, row.sourceFamily, row.sourceOriginId, row.sourceApp,
      row.deviceModel, row.recordingMethod, row.providerField, row.measurementProtocol,
      row.measurementWindowSeconds, row.physiologicalContext, row.providerAlgorithmVersion,
      row.externalId, row.revision, row.metric, row.statistic, row.value, row.unit, row.granularity,
      row.physicalStartAt, row.physicalEndAt, row.providerSessionEndAt, row.timeZoneStartId, row.timeZoneEndId,
      row.localOffsetStartMinutes, row.localOffsetEndMinutes, row.civilDate, row.capturedAt,
      row.syncedAt, row.ingestedAt, row.sampleCount, row.expectedSampleCount, row.missingReason,
      row.deleted ? 1 : 0, row.qualityFlagsJSON, row.providerMetadataJSON, row.payloadDigest,
      uid, uid, fence.checkpointDataType ?? fence.dataType, fence.scanId, fence.leaseOwner
    );
  });
  const results = await database.batch(statements);
  const inserted = new Set<string>();
  results.forEach((result, index) => {
    if ((result.meta.changes ?? 0) > 0) {
      const value = items[index].value;
      inserted.add(revisionKey(value.externalId, value.providerField, value.revision));
    }
  });
  return inserted;
}

async function hasGoogleSyncFence(database: D1Database, uid: string, fence: GoogleSyncFence): Promise<boolean> {
  const row = await database.prepare(`
    SELECT 1 AS ok
    FROM google_health_connections AS connection
    JOIN google_health_sync_checkpoints AS checkpoint
      ON checkpoint.firebase_uid = connection.firebase_uid
    WHERE connection.firebase_uid = ?
      AND connection.status = 'connected'
      AND checkpoint.data_type = ?
      AND checkpoint.scan_id = ?
      AND checkpoint.lease_owner = ?
    LIMIT 1
  `).bind(uid, fence.checkpointDataType ?? fence.dataType, fence.scanId, fence.leaseOwner).first<{ ok: number }>();
  return row?.ok === 1;
}

async function googleContentDigest(value: HealthObservationInput): Promise<string> {
  const canonical = JSON.stringify({ ...value, revision: 0, syncedAt: null });
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function rowToObservation(row: typeof healthObservations.$inferSelect, syncedAt: number): HealthObservationInput {
  const qualityFlags = parseQualityFlags(row.qualityFlagsJSON);
  return {
    provider: "google_health", sourceFamily: row.sourceFamily as HealthObservationInput["sourceFamily"],
    sourceOriginId: row.sourceOriginId, sourceApp: row.sourceApp, deviceModel: row.deviceModel,
    recordingMethod: row.recordingMethod as HealthObservationInput["recordingMethod"],
    providerField: row.providerField, measurementProtocol: row.measurementProtocol,
    measurementWindowSeconds: row.measurementWindowSeconds,
    physiologicalContext: row.physiologicalContext as HealthObservationInput["physiologicalContext"],
    providerAlgorithmVersion: row.providerAlgorithmVersion,
    externalId: row.externalId, revision: 0,
    metric: row.metric as HealthObservationInput["metric"],
    statistic: row.statistic as HealthObservationInput["statistic"],
    value: null, unit: row.unit, granularity: row.granularity as HealthObservationInput["granularity"],
    physicalStartAt: row.physicalStartAt, physicalEndAt: row.physicalEndAt,
    providerSessionEndAt: row.providerSessionEndAt,
    timeZoneStartId: row.timeZoneStartId, timeZoneEndId: row.timeZoneEndId,
    localOffsetStartMinutes: row.localOffsetStartMinutes, localOffsetEndMinutes: row.localOffsetEndMinutes,
    civilDate: row.civilDate, capturedAt: row.capturedAt, syncedAt,
    sampleCount: row.sampleCount, expectedSampleCount: row.expectedSampleCount,
    missingReason: "deleted", deleted: true, qualityFlags,
    providerMetadata: parseProviderMetadata(row.providerMetadataJSON),
  };
}

function parseQualityFlags(raw: string): HealthObservationInput["qualityFlags"] {
  try {
    const values = JSON.parse(raw);
    return Array.isArray(values) ? values as HealthObservationInput["qualityFlags"] : [];
  } catch {
    return [];
  }
}

function parseProviderMetadata(raw: string): HealthObservationInput["providerMetadata"] {
  try { const value = JSON.parse(raw); return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
  catch { return {}; }
}

function chainKey(externalId: string, providerField: string): string {
  return `${externalId}\u0000${providerField}`;
}

function revisionKey(externalId: string, providerField: string, revision: number): string {
  return `${chainKey(externalId, providerField)}\u0000${revision}`;
}

function observationRow(uid: string, value: HealthObservationInput, ingestedAt: number, digest: string) {
  return {
    id: crypto.randomUUID(), firebaseUid: uid,
    provider: value.provider, sourceFamily: value.sourceFamily,
    sourceOriginId: value.sourceOriginId, sourceApp: value.sourceApp,
    deviceModel: value.deviceModel, recordingMethod: value.recordingMethod,
    providerField: value.providerField, measurementProtocol: value.measurementProtocol,
    measurementWindowSeconds: value.measurementWindowSeconds,
    physiologicalContext: value.physiologicalContext,
    providerAlgorithmVersion: value.providerAlgorithmVersion,
    externalId: value.externalId, revision: value.revision,
    metric: value.metric, statistic: value.statistic,
    value: value.value, unit: value.unit, granularity: value.granularity,
    physicalStartAt: value.physicalStartAt, physicalEndAt: value.physicalEndAt,
    providerSessionEndAt: value.providerSessionEndAt,
    timeZoneStartId: value.timeZoneStartId, timeZoneEndId: value.timeZoneEndId,
    localOffsetStartMinutes: value.localOffsetStartMinutes,
    localOffsetEndMinutes: value.localOffsetEndMinutes,
    civilDate: value.civilDate, capturedAt: value.capturedAt,
    syncedAt: value.syncedAt, ingestedAt,
    sampleCount: value.sampleCount, expectedSampleCount: value.expectedSampleCount,
    missingReason: value.missingReason, deleted: value.deleted,
    qualityFlagsJSON: JSON.stringify(value.qualityFlags), providerMetadataJSON: JSON.stringify(value.providerMetadata), payloadDigest: digest,
  };
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}
