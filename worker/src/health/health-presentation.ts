import type { Env } from "../types";

export type Provider = "apple_health" | "google_health";
export interface PresentationCandidate {
  provider: Provider; sourceFamily: string; sourceApp: string | null; deviceModel: string | null;
  recordingMethod: string | null; value: number; unit: string; capturedAt: number | null; civilDate: string | null;
}
export interface PresentationMetric {
  metric: string; statistic: string; value: number | null; unit: string; capturedAt: number | null; civilDate: string | null;
  freshness: "fresh" | "stale" | "unknown"; confidence: "high" | "medium" | "low" | "insufficient";
  status: "available" | "missing" | "conflict"; missingReason: string | null;
  selectedSource: Omit<PresentationCandidate, "value" | "unit" | "capturedAt" | "civilDate"> | null;
  candidates: PresentationCandidate[];
}

interface Row extends PresentationCandidate { metric: string; statistic: string }

export async function buildHealthPresentation(env: Env, uid: string, input: {
  startAt: number; endAt: number; startCivilDate: string; endCivilDate: string; preferredProviders: Provider[];
}): Promise<{ metrics: PresentationMetric[]; conflicts: Array<{ metric: string; statistic: string; reason: "cross_provider_disagreement" | "source_lineage_overlap"; providers: string[] }> }> {
  const result = await env.DB.prepare(`WITH physical_ranked AS (
    SELECT provider,source_family,source_origin_id,source_app,device_model,recording_method,external_id,provider_field,revision,metric,statistic,value,unit,captured_at,civil_date,deleted,missing_reason,
      ROW_NUMBER() OVER (PARTITION BY provider,external_id,provider_field ORDER BY revision DESC) AS rn
    FROM health_observations WHERE firebase_uid=? AND provider IN ('apple_health','google_health') AND physical_end_at>? AND physical_start_at<?
  ), civil_ranked AS (
    SELECT provider,source_family,source_origin_id,source_app,device_model,recording_method,external_id,provider_field,revision,metric,statistic,value,unit,NULL AS captured_at,civil_date,deleted,missing_reason,
      ROW_NUMBER() OVER (PARTITION BY provider,external_id,provider_field ORDER BY revision DESC) AS rn
    FROM health_civil_observations WHERE firebase_uid=? AND provider IN ('apple_health','google_health') AND civil_date>=? AND civil_date<?
  ), current AS (SELECT * FROM physical_ranked WHERE rn=1 UNION ALL SELECT * FROM civil_ranked WHERE rn=1),
  grouped AS (
    SELECT provider,metric,statistic,unit,source_family,source_origin_id,source_app,device_model,recording_method,
      CASE WHEN statistic IN ('sum','duration') THEN SUM(value) WHEN statistic='minimum' THEN MIN(value) WHEN statistic='maximum' THEN MAX(value) ELSE AVG(value) END AS value,
      MAX(captured_at) AS captured_at, MAX(civil_date) AS civil_date
    FROM current WHERE deleted=0 AND missing_reason IS NULL AND value IS NOT NULL
    GROUP BY provider,metric,statistic,unit,source_family,source_origin_id,source_app,device_model,recording_method
  ) SELECT provider, metric, statistic, unit, source_family AS sourceFamily,
      source_app AS sourceApp, device_model AS deviceModel, recording_method AS recordingMethod,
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
    const lineageConflict = [...byProvider.values()].some((items) => items.length > 1);
    const providerRepresentatives = [...byProvider.values()].map((items) => [...items].sort(candidateOrder)[0]);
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
  sourceApp: row.sourceApp, deviceModel: row.deviceModel, recordingMethod: row.recordingMethod,
  value: row.value, unit: row.unit, capturedAt: row.capturedAt, civilDate: row.civilDate }; }
function materiallyDifferent(values: number[]): boolean {
  const min = Math.min(...values), max = Math.max(...values);
  return max - min > Math.max(Math.abs(max), Math.abs(min), 1) * 0.1;
}
function candidateOrder(a: PresentationCandidate, b: PresentationCandidate): number {
  return (b.capturedAt ?? 0) - (a.capturedAt ?? 0) || a.provider.localeCompare(b.provider);
}
function sourceOf(value: PresentationCandidate) {
  return { provider: value.provider, sourceFamily: value.sourceFamily, sourceApp: value.sourceApp, deviceModel: value.deviceModel, recordingMethod: value.recordingMethod };
}
