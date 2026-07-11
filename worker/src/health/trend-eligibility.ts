import type { HealthObservationInput } from "./observations";

export const HEALTH_TREND_MODEL_ID = "healthspan-trend-v1";
export const HEALTH_TREND_MODEL_VERSION = 1;
export const HEALTH_TREND_LOOKBACK_DAYS = 56;

export type HealthDomain = "cardiorespiratory" | "activity" | "sleep" | "autonomic" | "body";

export interface DailyHealthFact {
  metric: HealthObservationInput["metric"];
  measurementProtocol: string;
  physiologicalContext: string;
  statistic: string;
  unit: string;
  civilDate: string;
  value: number | null;
  provider: string | null;
  sourceOriginId: string | null;
  deviceModel: string | null;
  providerAlgorithmVersion: string | null;
  latestCapturedAt: number | null;
  sampleCount: number;
  missingCount: number;
  qualityFlagCount: number;
  unresolved: boolean;
  unresolvedReason: "source_conflict" | "overlap" | "duplicate_daily_aggregate" | null;
}

const domainMetrics: Record<HealthDomain, HealthObservationInput["metric"][]> = {
  cardiorespiratory: ["vo2_max"],
  activity: ["steps", "active_energy", "active_minutes", "sedentary_minutes", "active_zone_minutes", "time_in_heart_rate_zone", "activity_level_duration", "distance", "altitude_gain", "swim_strokes", "workout_duration"],
  sleep: ["sleep_core", "sleep_deep", "sleep_rem", "sleep_awake"],
  autonomic: ["resting_heart_rate", "hrv_sdnn", "hrv_rmssd", "respiratory_rate", "spo2", "skin_temperature_delta"],
  body: ["weight", "body_fat"],
};

export async function buildHealthTrendEligibility(facts: DailyHealthFact[], now: number, explicitAsOfCivilDate?: string) {
  const asOfDate = explicitAsOfCivilDate ?? new Date(now).toISOString().slice(0, 10);
  const series = await buildSeries(facts, now, asOfDate);
  const domains = (Object.keys(domainMetrics) as HealthDomain[]).map((domain) => {
    const candidates = series.filter((item) => domainMetrics[domain].includes(item.metric));
    const basis = [...candidates].sort(compareSeries)[0] ?? null;
    const competingCalibratedSources = candidates.filter((item) =>
      item.state === "early" || item.state === "established"
    ).filter((item) => basis !== null && item.sourceKey !== basis.sourceKey);
    const sourceSelectionRequired = competingCalibratedSources.length > 0;
    return {
      domain,
      state: sourceSelectionRequired ? "source_selection_required" as const : basis?.state ?? "insufficient" as const,
      sourceSelectionRequired,
      basisSeries: basis?.seriesKey ?? null,
      staleWarning: basis?.staleWarning ?? false,
      staleSuppressed: basis?.staleSuppressed ?? false,
      dataQualityScore: basis?.dataQualityScore ?? 0,
      dataQualityMeaning: "data_quality_score_not_clinical_confidence" as const,
      trend: sourceSelectionRequired || basis?.staleSuppressed ? null : basis?.trend ?? null,
      exclusions: {
        unresolvedDays: candidates.reduce((sum, item) => sum + item.unresolvedDays.length, 0),
        explicitMissingDays: candidates.reduce((sum, item) => sum + item.daysMissing, 0),
        qualityFlaggedObservations: candidates.reduce((sum, item) => sum + item.qualityFlagCount, 0),
        reasons: [...new Set(candidates.flatMap((item) => item.unresolvedReasons))],
      },
      sourceMix: [...new Set(candidates.map((item) => item.sourceKey))].sort(),
      series: candidates,
    };
  });
  const canonicalInput = facts.map((fact) => ({
    ...fact,
    value: fact.value === null ? null : Number(fact.value),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const sleepDomain = domains.find((domain) => domain.domain === "sleep")!;
  const autonomicDomain = domains.find((domain) => domain.domain === "autonomic")!;
  const recoveryInputsReady = [sleepDomain, autonomicDomain].every((domain) =>
    (domain.state === "early" || domain.state === "established") && !domain.staleSuppressed
  );
  return {
    model: { id: HEALTH_TREND_MODEL_ID, version: HEALTH_TREND_MODEL_VERSION },
    asOf: now,
    asOfCivilDate: asOfDate,
    inputDigest: await sha256(JSON.stringify(canonicalInput)),
    evidence: {
      dailyFactCount: facts.length,
      firstCivilDate: facts.map((fact) => fact.civilDate).sort()[0] ?? null,
      lastCivilDate: facts.map((fact) => fact.civilDate).sort().at(-1) ?? null,
    },
    healthspanTrend: {
      kind: "domain_only" as const,
      compositeScore: null,
      biologicalAge: null,
      paceOfAging: null,
      reason: "no_validated_composite_or_aging_model" as const,
    },
    recovery: {
      score: null,
      state: "not_computed" as const,
      inputsReadyForFutureValidatedModel: recoveryInputsReady,
      requiredDomains: ["sleep", "autonomic"] as const,
      reason: "no_validated_recovery_formula" as const,
    },
    domains,
  };
}

async function buildSeries(facts: DailyHealthFact[], now: number, asOfDate: string) {
  const groups = new Map<string, DailyHealthFact[]>();
  const orderedFacts = [...facts].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  for (const fact of orderedFacts) {
    const sourceKey = sourceKeyFor(fact);
    const key = [
      fact.metric, fact.measurementProtocol, fact.physiologicalContext,
      fact.statistic, fact.unit, sourceKey,
    ].join("\u0000");
    groups.set(key, [...(groups.get(key) ?? []), fact]);
  }
  return await Promise.all([...groups.entries()].map(async ([seriesKey, items]) => {
    const sourceKey = sourceKeyFor(items[0]);
    const valid = items.filter((item) => !item.unresolved && item.value !== null);
    const chronological = [...valid].sort((a, b) => a.civilDate.localeCompare(b.civilDate));
    const earlyBaseline = windowValues(chronological, addDays(asOfDate, -56), addDays(asOfDate, -14));
    const earlyCurrent = windowValues(chronological, addDays(asOfDate, -14), asOfDate);
    const establishedPrior = windowValues(chronological, addDays(asOfDate, -56), addDays(asOfDate, -28));
    const establishedCurrent = windowValues(chronological, addDays(asOfDate, -28), asOfDate);
    const established = establishedPrior.length >= 20 && establishedCurrent.length >= 20;
    const early = earlyBaseline.length >= 28 && earlyCurrent.length >= 10;
    const state = established ? "established" as const : early ? "early" as const : "insufficient" as const;
    const baselineValues = established ? establishedPrior : earlyBaseline;
    const currentValues = established ? establishedCurrent : earlyCurrent;
    const baselineMedian = state === "insufficient" ? null : median(baselineValues);
    const currentMedian = state === "insufficient" ? null : median(currentValues);
    const comparisonTransform = domainMetrics.activity.includes(items[0].metric) ? "log1p" as const : "identity" as const;
    const transformForComparison = comparisonTransform === "log1p"
      ? (value: number) => Math.log1p(Math.max(0, value))
      : (value: number) => value;
    const comparisonBaselineValues = baselineValues.map(transformForComparison);
    const comparisonCurrentValues = currentValues.map(transformForComparison);
    const comparisonBaselineMedian = state === "insufficient" ? null : median(comparisonBaselineValues);
    const comparisonCurrentMedian = state === "insufficient" ? null : median(comparisonCurrentValues);
    const robustScale = comparisonBaselineMedian === null
      ? null
      : robustDispersion(comparisonBaselineValues, comparisonBaselineMedian);
    const latestCapturedAt = maximum(valid.map((item) => item.latestCapturedAt));
    const latestCivilDate = valid.map((item) => item.civilDate).sort().at(-1) ?? null;
    // Civil-only provider facts have no physical instant. Their freshness is a
    // calendar-day age in the user's explicit timezone, never a fabricated UTC
    // midnight. Physical facts retain hour-level freshness.
    const freshnessHours = latestCapturedAt !== null
      ? Math.max(0, (now - latestCapturedAt) / 3_600_000)
      : latestCivilDate === null ? null : civilDayDifference(latestCivilDate, asOfDate) * 24;
    const staleWarning = freshnessHours === null || freshnessHours > 36;
    const staleSuppressed = freshnessHours === null || freshnessHours > 72;
    const unresolvedDays = items.filter((item) => item.unresolved).map((item) => item.civilDate);
    const coverage = valid.length / HEALTH_TREND_LOOKBACK_DAYS;
    const consistency = ratio(valid.length, valid.length + unresolvedDays.length);
    const quality = ratio(
      items.reduce((sum, item) => sum + item.sampleCount, 0),
      items.reduce((sum, item) => sum + item.sampleCount + item.qualityFlagCount, 0)
    );
    const trend = baselineMedian === null || currentMedian === null ? null : {
      baselineMedian: round4(baselineMedian),
      currentMedian: round4(currentMedian),
      medianChange: round4(currentMedian - baselineMedian),
      comparisonTransform,
      comparisonMedianChange: comparisonBaselineMedian === null || comparisonCurrentMedian === null
        ? null
        : round4(comparisonCurrentMedian - comparisonBaselineMedian),
      standardizedChange: robustScale && robustScale > 0 && comparisonBaselineMedian !== null && comparisonCurrentMedian !== null
        ? round4((comparisonCurrentMedian - comparisonBaselineMedian) / robustScale)
        : null,
      robustScale: robustScale === null ? null : round4(robustScale),
      directionIsNotClinicalInterpretation: true,
    };
    return {
      seriesKey,
      sourceKey,
      metric: items[0].metric,
      measurementProtocol: items[0].measurementProtocol,
      physiologicalContext: items[0].physiologicalContext,
      statistic: items[0].statistic,
      unit: items[0].unit,
      provider: items[0].provider,
      sourceOriginId: items[0].sourceOriginId,
      deviceModel: items[0].deviceModel,
      providerAlgorithmVersion: items[0].providerAlgorithmVersion,
      state,
      windows: {
        early: {
          baseline: { startInclusive: addDays(asOfDate, -56), endExclusive: addDays(asOfDate, -14), validDays: earlyBaseline.length, requiredDays: 28 },
          current: { startInclusive: addDays(asOfDate, -14), endExclusive: asOfDate, validDays: earlyCurrent.length, requiredDays: 10 },
        },
        established: {
          prior: { startInclusive: addDays(asOfDate, -56), endExclusive: addDays(asOfDate, -28), validDays: establishedPrior.length, requiredDays: 20 },
          current: { startInclusive: addDays(asOfDate, -28), endExclusive: asOfDate, validDays: establishedCurrent.length, requiredDays: 20 },
        },
      },
      daysWithData: valid.length,
      latestValue: chronological.at(-1)?.value ?? null,
      daysMissing: items.filter((item) => item.missingCount > 0 && item.value === null).length,
      unresolvedDays,
      unresolvedReasons: [...new Set(items.flatMap((item) => item.unresolvedReason ? [item.unresolvedReason] : []))],
      coverage: round4(coverage),
      latestCapturedAt,
      freshnessHours: freshnessHours === null ? null : round2(freshnessHours),
      staleWarning,
      staleSuppressed,
      dataQualityScore: round4(coverage * consistency * quality * (staleSuppressed ? 0 : staleWarning ? 0.5 : 1)),
      qualityFlagCount: items.reduce((sum, item) => sum + item.qualityFlagCount, 0),
      evidence: {
        dailyFactCount: items.length,
        inputDigest: await sha256(JSON.stringify(items)),
      },
      trend: staleSuppressed ? null : trend,
    };
  }));
}

function civilDayDifference(earlier: string, later: string): number {
  const [ey, em, ed] = earlier.split("-").map(Number);
  const [ly, lm, ld] = later.split("-").map(Number);
  return Math.max(0, Math.round((Date.UTC(ly, lm - 1, ld) - Date.UTC(ey, em - 1, ed)) / 86_400_000));
}

function compareSeries(a: Awaited<ReturnType<typeof buildSeries>>[number], b: Awaited<ReturnType<typeof buildSeries>>[number]): number {
  const rank = { established: 2, early: 1, insufficient: 0 };
  return rank[b.state] - rank[a.state] || b.daysWithData - a.daysWithData || a.seriesKey.localeCompare(b.seriesKey);
}

function sourceKeyFor(fact: DailyHealthFact): string {
  return [
    fact.provider ?? "unknown-provider", fact.sourceOriginId ?? "unknown-source",
    fact.measurementProtocol, fact.deviceModel ?? "unknown-device",
    fact.providerAlgorithmVersion ?? "unknown-algorithm",
  ].join("|");
}

function windowValues(facts: DailyHealthFact[], startInclusive: string, endExclusive: string): number[] {
  return facts.filter((fact) => fact.civilDate >= startInclusive && fact.civilDate < endExclusive).map((fact) => fact.value!);
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function robustDispersion(values: number[], center: number): number | null {
  const mad = median(values.map((value) => Math.abs(value - center)));
  if (mad > 0) return mad * 1.4826;
  const sorted = [...values].sort((a, b) => a - b);
  const iqr = percentile(sorted, 0.75) - percentile(sorted, 0.25);
  return iqr > 0 ? iqr / 1.349 : null;
}

function percentile(sorted: number[], quantile: number): number {
  if (sorted.length === 0) return 0;
  const index = (sorted.length - 1) * quantile;
  const lower = Math.floor(index);
  const fraction = index - lower;
  return sorted[lower + 1] === undefined ? sorted[lower] : sorted[lower] + fraction * (sorted[lower + 1] - sorted[lower]);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, 0.5);
}

function maximum(values: Array<number | null>): number | null {
  const finite = values.filter((value): value is number => value !== null && Number.isFinite(value));
  return finite.length > 0 ? Math.max(...finite) : null;
}

function ratio(numerator: number, denominator: number): number { return denominator > 0 ? numerator / denominator : 0; }
function round2(value: number): number { return Math.round(value * 100) / 100; }
function round4(value: number): number { return Math.round(value * 10_000) / 10_000; }

async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
