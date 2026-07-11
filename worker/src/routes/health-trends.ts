import { Hono } from "hono";
import type { AppBindings } from "../types";
import {
  buildHealthTrendEligibility, HEALTH_TREND_LOOKBACK_DAYS,
  type DailyHealthFact,
} from "../health/trend-eligibility";

const router = new Hono<AppBindings>();

router.get("/health-trends/eligibility", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const now = Date.now();
  const user = await c.env.DB.prepare("SELECT civil_time_zone_id AS civilTimeZoneId FROM users WHERE firebase_uid=?")
    .bind(uid).first<{ civilTimeZoneId: string | null }>();
  if (!user?.civilTimeZoneId) return c.json({ error: "civil_time_zone_required" }, 409);
  const asOfCivilDate = civilDateInTimeZone(now, user.civilTimeZoneId);
  const windowStartCivilDate = addCivilDays(asOfCivilDate, -HEALTH_TREND_LOOKBACK_DAYS);
  // Physical bounds are only a query optimization. Civil-date predicates are
  // authoritative, and the 14-hour envelope covers every valid UTC offset.
  const windowStart = now - (HEALTH_TREND_LOOKBACK_DAYS + 1) * 24 * 60 * 60 * 1000;
  const windowEnd = now + 24 * 60 * 60 * 1000;
  const rows = await c.env.DB.prepare(DAILY_FACTS_SQL).bind(
    uid, windowStart, windowEnd, windowStartCivilDate, asOfCivilDate, uid,
    windowStartCivilDate, asOfCivilDate
  ).all<DailyHealthFact>();
  c.header("Cache-Control", "private, no-store");
  return c.json(await buildHealthTrendEligibility(rows.results, now, asOfCivilDate));
});

function civilDateInTimeZone(timestamp: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(timestamp);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function addCivilDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

// The database performs revision selection, overlap detection, source-lineage
// conflict detection and daily aggregation. High-frequency raw samples never
// need to be materialized in Worker memory.
const DAILY_FACTS_SQL = `
WITH physical_ranked AS (
  SELECT firebase_uid, provider, external_id, provider_field, revision, metric,
    measurement_protocol, physiological_context, statistic, unit, civil_date,
    source_origin_id, device_model, provider_algorithm_version, value, deleted,
    captured_at, missing_reason, quality_flags_json, granularity, physical_start_at, physical_end_at,
    ROW_NUMBER() OVER (
      PARTITION BY firebase_uid, provider, external_id, provider_field
      ORDER BY revision DESC
    ) AS revision_rank
  FROM health_observations AS observation
  WHERE firebase_uid = ? AND physical_start_at >= ? AND physical_start_at < ?
    AND civil_date >= ? AND civil_date <= ?
), civil_ranked AS (
  SELECT firebase_uid, provider, external_id, provider_field, revision, metric,
    measurement_protocol, physiological_context, statistic, unit, civil_date,
    source_origin_id, device_model, provider_algorithm_version, value, deleted,
    NULL AS captured_at, missing_reason, quality_flags_json,
    'daily_aggregate' AS granularity,
    NULL AS physical_start_at,
    NULL AS physical_end_at,
    ROW_NUMBER() OVER (
      PARTITION BY firebase_uid, provider, external_id, provider_field
      ORDER BY revision DESC
    ) AS revision_rank
  FROM health_civil_observations AS observation
  WHERE firebase_uid = ? AND civil_date >= ? AND civil_date <= ?
), ranked AS (
  SELECT * FROM physical_ranked
  UNION ALL
  SELECT * FROM civil_ranked
), latest AS (
  SELECT *,
    MAX(physical_end_at) OVER (
      PARTITION BY metric, provider_field, measurement_protocol,
        physiological_context, statistic, unit, civil_date, provider, source_origin_id,
        COALESCE(device_model, ''), COALESCE(provider_algorithm_version, '')
      ORDER BY physical_start_at, physical_end_at, external_id
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ) AS prior_end_at
  FROM ranked
  WHERE revision_rank = 1
), lineage AS (
  SELECT metric, measurement_protocol, physiological_context,
    statistic, unit, civil_date, provider, source_origin_id, device_model, provider_algorithm_version,
    CASE
      WHEN statistic IN ('sum', 'duration') THEN SUM(CASE WHEN deleted = 0 THEN value END)
      WHEN statistic = 'minimum' THEN MIN(CASE WHEN deleted = 0 THEN value END)
      WHEN statistic = 'maximum' THEN MAX(CASE WHEN deleted = 0 THEN value END)
      ELSE AVG(CASE WHEN deleted = 0 THEN value END)
    END AS aggregate_value,
    MAX(CASE WHEN deleted = 0 AND value IS NOT NULL THEN captured_at END) AS latest_captured_at,
    SUM(CASE WHEN deleted = 0 AND value IS NOT NULL THEN 1 ELSE 0 END) AS sample_count,
    SUM(CASE WHEN deleted = 0 AND missing_reason IS NOT NULL THEN 1 ELSE 0 END) AS missing_count,
    SUM(CASE WHEN deleted = 0 AND quality_flags_json <> '[]' THEN 1 ELSE 0 END) AS quality_flag_count,
    MAX(CASE
      WHEN deleted = 0 AND granularity = 'interval'
        AND prior_end_at IS NOT NULL AND physical_start_at < prior_end_at THEN 1
      ELSE 0 END) AS has_overlap,
    SUM(CASE WHEN deleted = 0 AND value IS NOT NULL AND granularity = 'daily_aggregate' THEN 1 ELSE 0 END) AS daily_count
  FROM latest
  GROUP BY metric, measurement_protocol, physiological_context,
    statistic, unit, civil_date, provider, source_origin_id, device_model, provider_algorithm_version
), daily AS (
  SELECT metric, measurement_protocol, physiological_context, statistic, unit, civil_date,
    COUNT(CASE WHEN sample_count + missing_count > 0 THEN 1 END) AS lineage_count,
    MAX(aggregate_value) AS single_value,
    MAX(provider) AS single_provider,
    MAX(source_origin_id) AS single_source_origin_id,
    MAX(device_model) AS single_device_model,
    MAX(provider_algorithm_version) AS single_provider_algorithm_version,
    MAX(latest_captured_at) AS latest_captured_at,
    SUM(sample_count) AS sample_count,
    SUM(missing_count) AS missing_count,
    SUM(quality_flag_count) AS quality_flag_count,
    MAX(has_overlap) AS has_overlap,
    MAX(daily_count) AS maximum_daily_count
  FROM lineage
  GROUP BY metric, measurement_protocol, physiological_context, statistic, unit, civil_date
)
SELECT metric, measurement_protocol AS measurementProtocol,
  physiological_context AS physiologicalContext, statistic, unit, civil_date AS civilDate,
  CASE WHEN lineage_count = 1 AND has_overlap = 0 AND maximum_daily_count <= 1
    THEN single_value ELSE NULL END AS value,
  CASE WHEN lineage_count = 1 THEN single_provider ELSE NULL END AS provider,
  CASE WHEN lineage_count = 1 THEN single_source_origin_id ELSE NULL END AS sourceOriginId,
  CASE WHEN lineage_count = 1 THEN single_device_model ELSE NULL END AS deviceModel,
  CASE WHEN lineage_count = 1 THEN single_provider_algorithm_version ELSE NULL END AS providerAlgorithmVersion,
  latest_captured_at AS latestCapturedAt, sample_count AS sampleCount,
  missing_count AS missingCount, quality_flag_count AS qualityFlagCount,
  CASE WHEN lineage_count > 1 OR has_overlap = 1 OR maximum_daily_count > 1 THEN 1 ELSE 0 END AS unresolved,
  CASE
    WHEN lineage_count > 1 THEN 'source_conflict'
    WHEN has_overlap = 1 THEN 'overlap'
    WHEN maximum_daily_count > 1 THEN 'duplicate_daily_aggregate'
    ELSE NULL END AS unresolvedReason
FROM daily
WHERE lineage_count > 0
ORDER BY civil_date ASC, metric ASC, measurement_protocol ASC, physiological_context ASC
`;

export default router;
