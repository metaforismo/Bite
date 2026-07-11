import type { Env } from "../types";

export type Provider = "apple_health" | "google_health";
export interface PresentationCandidate {
  provider: Provider; sourceFamily: string; sourceOriginId: string; sourceApp: string | null; deviceModel: string | null;
  recordingMethod: string | null; value: number; unit: string; capturedAt: number | null; civilDate: string | null;
  measurementProtocol: string; physiologicalContext: string; providerAlgorithmVersion: string | null;
  providerMetadata: Record<string, string | number | boolean | null>; qualityFlags: string[];
}
export interface PresentationMetric {
  metric: string; statistic: string; value: number | null; unit: string; capturedAt: number | null; civilDate: string | null;
  freshness: "fresh" | "stale" | "unknown"; confidence: "high" | "medium" | "low" | "insufficient";
  status: "available" | "missing" | "conflict"; missingReason: string | null;
  selectedSource: Omit<PresentationCandidate, "value" | "unit" | "capturedAt" | "civilDate" | "sourceOriginId"> | null;
  candidates: PresentationCandidate[];
}

interface Row extends PresentationCandidate { metric: string; statistic: string; providerMetadataJSON: string; qualityFlagsJSON: string }

export async function buildHealthPresentation(env: Env, uid: string, input: {
  startAt: number; endAt: number; startCivilDate: string; endCivilDate: string; preferredProviders: Provider[];
}): Promise<{ metrics: PresentationMetric[]; conflicts: Array<{ metric: string; statistic: string; reason: "cross_provider_disagreement" | "source_lineage_overlap"; providers: string[] }> }> {
  const result = await env.DB.prepare(`WITH physical_ranked AS (
    SELECT provider,source_family,source_origin_id,source_app,device_model,recording_method,measurement_protocol,physiological_context,provider_algorithm_version,provider_metadata_json,quality_flags_json,external_id,provider_field,revision,metric,statistic,value,unit,captured_at,civil_date,deleted,missing_reason,
      ROW_NUMBER() OVER (PARTITION BY provider,external_id,provider_field ORDER BY revision DESC) AS rn
    FROM health_observations WHERE firebase_uid=? AND provider IN ('apple_health','google_health') AND physical_end_at>? AND physical_start_at<?
  ), civil_ranked AS (
    SELECT provider,source_family,source_origin_id,source_app,device_model,recording_method,measurement_protocol,physiological_context,provider_algorithm_version,provider_metadata_json,quality_flags_json,external_id,provider_field,revision,metric,statistic,value,unit,NULL AS captured_at,civil_date,deleted,missing_reason,
      ROW_NUMBER() OVER (PARTITION BY provider,external_id,provider_field ORDER BY revision DESC) AS rn
    FROM health_civil_observations WHERE firebase_uid=? AND provider IN ('apple_health','google_health') AND civil_date>=? AND civil_date<?
  ), current AS (SELECT * FROM physical_ranked WHERE rn=1 UNION ALL SELECT * FROM civil_ranked WHERE rn=1),
  grouped AS (
    SELECT provider,metric,statistic,unit,source_family,source_origin_id,source_app,device_model,recording_method,measurement_protocol,physiological_context,provider_algorithm_version,provider_metadata_json,quality_flags_json,
      CASE WHEN statistic IN ('sum','duration') THEN SUM(value) WHEN statistic='minimum' THEN MIN(value) WHEN statistic='maximum' THEN MAX(value) ELSE AVG(value) END AS value,
      MAX(captured_at) AS captured_at, MAX(civil_date) AS civil_date
    FROM current WHERE deleted=0 AND missing_reason IS NULL AND value IS NOT NULL
    GROUP BY provider,metric,statistic,unit,source_family,source_origin_id,source_app,device_model,recording_method,measurement_protocol,physiological_context,provider_algorithm_version,provider_metadata_json,quality_flags_json
  ) SELECT provider, metric, statistic, unit, source_family AS sourceFamily,
      source_origin_id AS sourceOriginId, source_app AS sourceApp, device_model AS deviceModel, recording_method AS recordingMethod,
      measurement_protocol AS measurementProtocol, physiological_context AS physiologicalContext,
      provider_algorithm_version AS providerAlgorithmVersion, provider_metadata_json AS providerMetadataJSON, quality_flags_json AS qualityFlagsJSON,
      value, captured_at AS capturedAt, civil_date AS civilDate
    FROM grouped ORDER BY metric,statistic,provider,captured_at DESC`)
    .bind(uid, input.startAt, input.endAt, uid, input.startCivilDate, input.endCivilDate).all<Row>();
  const grouped = new Map<string, Row[]>();
  for (const row of result.results ?? []) {
    if (row.provider !== "apple_health" && row.provider !== "google_health") continue;
    const key = `${row.metric}\0${row.statistic}`;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  const conflicts: Array<{ metric: string; statistic: string; reason: "cross_provider_disagreement" | "source_lineage_overlap"; providers: string[] }> = [];
  const metrics = [...grouped.entries()].map(([key, rows]) => {
    const [metric, statistic] = key.split("\0");
    const candidates = rows.map(candidateFromRow);
    const byProvider = new Map<Provider, PresentationCandidate[]>();
    for (const item of candidates) byProvider.set(item.provider, [...(byProvider.get(item.provider) ?? []), item]);
    // Distinct protocols and physiological contexts are legitimate parallel
    // facts (for example full/deep sleep respiratory rate or daily/intraday
    // HRV). A lineage conflict exists only when two source origins compete for
    // the same comparable protocol/context inside one provider.
    const lineageConflict = [...byProvider.values()].some((items) => {
      const comparable = new Map<string, Set<string>>();
      for (const item of items) {
        const key = `${item.measurementProtocol}\0${item.physiologicalContext}`;
        comparable.set(key, new Set([...(comparable.get(key) ?? []), item.sourceOriginId]));
      }
      return [...comparable.values()].some((origins) => origins.size > 1);
    });
    const providerRepresentatives = [...byProvider.values()].map((items) => [...items].sort((a, b) => protocolOrder(metric, a, b))[0]);
    const sameUnit = new Set(providerRepresentatives.map((item) => item.unit)).size === 1;
    const disagreement = providerRepresentatives.length > 1 && (!sameUnit || materiallyDifferent(providerRepresentatives.map((item) => item.value)));
    const preferred = lineageConflict ? undefined : input.preferredProviders.map((provider) => providerRepresentatives.find((candidate) => candidate.provider === provider)).find(Boolean);
    const selected = lineageConflict ? undefined : preferred ?? (!disagreement ? [...providerRepresentatives].sort(candidateOrder)[0] : undefined);
    if (lineageConflict) conflicts.push({ metric, statistic, reason: "source_lineage_overlap", providers: [...byProvider.keys()].sort() });
    else if (disagreement) conflicts.push({ metric, statistic, reason: "cross_provider_disagreement", providers: providerRepresentatives.map((item) => item.provider).sort() });
    const ageMs = selected?.capturedAt === null || selected?.capturedAt === undefined ? null : input.endAt - selected.capturedAt;
    return {
      metric, statistic, value: selected?.value ?? null,
      unit: selected?.unit ?? candidates[0]?.unit ?? "", capturedAt: selected?.capturedAt ?? null, civilDate: selected?.civilDate ?? null,
      freshness: ageMs === null ? "unknown" : ageMs <= 48 * 3_600_000 ? "fresh" : "stale",
      confidence: !selected ? "insufficient" : disagreement ? "low" : providerRepresentatives.length > 1 ? "high" : "medium",
      status: !selected ? (lineageConflict || disagreement ? "conflict" : "missing") : "available",
      missingReason: lineageConflict ? "source_lineage_overlap" : disagreement ? "cross_provider_disagreement" : selected ? null : "not_measured",
      selectedSource: selected ? sourceOf(selected) : null, candidates,
    } satisfies PresentationMetric;
  });
  return { metrics, conflicts };
}

function candidateFromRow(row: Row): PresentationCandidate { return { provider: row.provider, sourceFamily: row.sourceFamily,
  sourceOriginId: row.sourceOriginId, sourceApp: row.sourceApp, deviceModel: row.deviceModel, recordingMethod: row.recordingMethod,
  value: row.value, unit: row.unit, capturedAt: row.capturedAt, civilDate: row.civilDate,
  measurementProtocol: row.measurementProtocol, physiologicalContext: row.physiologicalContext,
  providerAlgorithmVersion: row.providerAlgorithmVersion, providerMetadata: parseObject((row as any).providerMetadataJSON),
  qualityFlags: parseStrings((row as any).qualityFlagsJSON) }; }
function materiallyDifferent(values: number[]): boolean {
  const min = Math.min(...values), max = Math.max(...values);
  return max - min > Math.max(Math.abs(max), Math.abs(min), 1) * 0.1;
}
function candidateOrder(a: PresentationCandidate, b: PresentationCandidate): number {
  return (b.capturedAt ?? 0) - (a.capturedAt ?? 0) || a.provider.localeCompare(b.provider);
}
function protocolOrder(metric: string, a: PresentationCandidate, b: PresentationCandidate): number {
  const rank = (value: PresentationCandidate): number => {
    const protocol = value.measurementProtocol;
    if (metric === "respiratory_rate") {
      if (protocol === "google_daily_main_sleep_respiratory_rate") return 0;
      if (protocol === "google_sleep_respiratory_rate_full") return 1;
      return protocol.startsWith("google_sleep_respiratory_rate_") ? 2 : 3;
    }
    if (metric === "hrv_rmssd") {
      if (protocol === "google_daily_deep_sleep_rmssd") return 0;
      if (protocol === "google_daily_rmssd") return 1;
      if (protocol === "google_intraday_rmssd") return 2;
    }
    if (metric === "hrv_sdnn") return protocol.includes("daily") ? 0 : 1;
    if (metric === "vo2_max") {
      if (protocol.includes("metabolic_cart")) return 0;
      if (protocol === "google_run_vo2_max" || protocol.includes("fitbit_run")) return 1;
      if (protocol === "google_daily_vo2_max") return value.qualityFlags.includes("provider_estimated") ? 4 : 2;
      return 3;
    }
    return 0;
  };
  return rank(a) - rank(b) || candidateOrder(a, b) || a.measurementProtocol.localeCompare(b.measurementProtocol);
}
function sourceOf(value: PresentationCandidate) {
  return { provider: value.provider, sourceFamily: value.sourceFamily, sourceApp: value.sourceApp, deviceModel: value.deviceModel,
    recordingMethod: value.recordingMethod, measurementProtocol: value.measurementProtocol, physiologicalContext: value.physiologicalContext,
    providerAlgorithmVersion: value.providerAlgorithmVersion, providerMetadata: value.providerMetadata, qualityFlags: value.qualityFlags };
}
function parseObject(raw: unknown): Record<string, string | number | boolean | null> { try { const v = JSON.parse(String(raw ?? "{}")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } }
function parseStrings(raw: unknown): string[] { try { const v = JSON.parse(String(raw ?? "[]")); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } }
