import type { GoogleCivilObservationInput } from "./google-health-mapper";
import type { GoogleSyncFence } from "./google-health-observation-store";
import { GoogleSyncFenceLostError } from "./google-health-observation-store";

export async function persistGoogleCivilObservations(database: D1Database, uid: string, values: GoogleCivilObservationInput[], now: number, fence: GoogleSyncFence) {
  let accepted = 0, duplicates = 0;
  for (const value of values) {
    const latest = await database.prepare(`SELECT revision,payload_digest AS digest FROM health_civil_observations
      WHERE firebase_uid=? AND provider='google_health' AND external_id=? AND provider_field=? ORDER BY revision DESC LIMIT 1`)
      .bind(uid, value.externalId, value.providerField).first<{ revision: number; digest: string }>();
    const digest = await contentDigest(value);
    if (latest?.digest === digest) { duplicates += 1; continue; }
    const revision = latest ? latest.revision + 1 : 0;
    const result = await database.prepare(`INSERT INTO health_civil_observations (
      id,firebase_uid,provider,source_family,source_origin_id,source_app,device_model,recording_method,
      provider_field,measurement_protocol,physiological_context,provider_algorithm_version,provider_metadata_json,external_id,revision,
      metric,statistic,value,unit,civil_date,synced_at,ingested_at,missing_reason,deleted,quality_flags_json,payload_digest)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
      WHERE EXISTS (SELECT 1 FROM google_health_connections WHERE firebase_uid=? AND status='connected')
      AND EXISTS (SELECT 1 FROM google_health_sync_checkpoints WHERE firebase_uid=? AND data_type=? AND scan_id=? AND lease_owner=?)`)
      .bind(crypto.randomUUID(), uid, value.provider, value.sourceFamily, value.sourceOriginId, value.sourceApp, value.deviceModel,
        value.recordingMethod, value.providerField, value.measurementProtocol, value.physiologicalContext, value.providerAlgorithmVersion, JSON.stringify(value.providerMetadata),
        value.externalId, revision, value.metric, value.statistic, value.value, value.unit, value.civilDate, value.syncedAt, now,
        value.missingReason, value.deleted ? 1 : 0, JSON.stringify(value.qualityFlags), digest,
        uid, uid, fence.checkpointDataType ?? fence.dataType, fence.scanId, fence.leaseOwner).run();
    if ((result.meta.changes ?? 0) === 0) throw new GoogleSyncFenceLostError();
    accepted += 1;
  }
  return { accepted, duplicates };
}

export async function tombstoneAbsentGoogleCivilObservations(database: D1Database, uid: string, dataType: string, scanId: string,
  startAt: number, endAt: number, now: number, fence: GoogleSyncFence): Promise<number> {
  const start = new Date(startAt).toISOString().slice(0, 10);
  const endDate = new Date(endAt);
  const end = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() + (endAt % 86_400_000 === 0 ? 0 : 1))).toISOString().slice(0, 10);
  const fieldsByType: Record<string, string[]> = {
    "daily-resting-heart-rate": ["dailyRestingHeartRate.beatsPerMinute"],
    "daily-heart-rate-variability": ["dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds", "dailyHeartRateVariability.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds"],
    "daily-oxygen-saturation": ["dailyOxygenSaturation.averagePercentage"],
    "daily-respiratory-rate": ["dailyRespiratoryRate.breathsPerMinute"],
    "daily-sleep-temperature-derivations": ["dailySleepTemperatureDerivations.nightlyTemperatureCelsius-minus-baselineTemperatureCelsius"],
    "daily-vo2-max": ["dailyVo2Max.vo2Max"],
  };
  const fields = fieldsByType[dataType] ?? [];
  if (fields.length === 0) return 0;
  const placeholders = fields.map(() => "?").join(",");
  const rows = await database.prepare(`SELECT * FROM health_civil_observations WHERE firebase_uid=? AND provider='google_health'
    AND provider_field IN (${placeholders}) AND civil_date>=? AND civil_date<? ORDER BY revision DESC`)
    .bind(uid, ...fields, start, end).all<Record<string, any>>();
  const seenRows = await database.prepare(`SELECT external_id AS externalId,provider_field AS providerField FROM google_health_sync_seen
    WHERE firebase_uid=? AND data_type=? AND scan_id=?`).bind(uid, dataType, scanId).all<{ externalId: string; providerField: string }>();
  const seen = new Set(seenRows.results.map((r) => `${r.externalId}\u0000${r.providerField}`));
  const latest = new Map<string, Record<string, any>>();
  for (const row of rows.results) {
    const key = `${row.external_id}\u0000${row.provider_field}`;
    if (!latest.has(key)) latest.set(key, row);
  }
  const tombstones: GoogleCivilObservationInput[] = [];
  for (const [key, row] of latest) {
    if (seen.has(key) || row.deleted) continue;
    tombstones.push({ provider: "google_health", sourceFamily: row.source_family, sourceOriginId: row.source_origin_id,
      sourceApp: row.source_app, deviceModel: row.device_model, recordingMethod: row.recording_method,
      providerField: row.provider_field, measurementProtocol: row.measurement_protocol, physiologicalContext: row.physiological_context,
      providerAlgorithmVersion: row.provider_algorithm_version, externalId: row.external_id, revision: 0, metric: row.metric,
      statistic: row.statistic, value: null, unit: row.unit, civilDate: row.civil_date, syncedAt: now,
      missingReason: "deleted", deleted: true, qualityFlags: JSON.parse(row.quality_flags_json),
      providerMetadata: JSON.parse(row.provider_metadata_json ?? "{}"),
    });
  }
  return (await persistGoogleCivilObservations(database, uid, tombstones, now, fence)).accepted;
}

async function contentDigest(value: GoogleCivilObservationInput): Promise<string> {
  const canonical = JSON.stringify({ ...value, revision: 0, syncedAt: 0 });
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
