import { z } from "zod";

export const HEALTH_METRICS = [
  "steps", "active_energy", "active_minutes", "sedentary_minutes",
  "active_zone_minutes", "time_in_heart_rate_zone", "activity_level_duration", "distance", "altitude_gain", "swim_strokes",
  "heart_rate", "resting_heart_rate", "hrv_sdnn", "hrv_rmssd",
  "respiratory_rate", "spo2", "skin_temperature_delta", "vo2_max",
  "sleep_core", "sleep_deep", "sleep_rem", "sleep_awake",
  "workout_duration", "weight", "body_fat",
  "core_body_temperature",
  "body_temperature", "basal_body_temperature",
] as const;

export const MISSING_REASONS = [
  "not_measured", "not_synced", "permission_denied", "unsupported",
  "off_wrist", "invalid", "excluded", "deleted",
] as const;

const unitsByMetric: Record<(typeof HEALTH_METRICS)[number], string[]> = {
  steps: ["count"],
  active_energy: ["kcal"],
  active_minutes: ["min"],
  sedentary_minutes: ["min"],
  active_zone_minutes: ["min"], time_in_heart_rate_zone: ["min"], activity_level_duration: ["min"],
  distance: ["m"], altitude_gain: ["m"], swim_strokes: ["count"],
  heart_rate: ["bpm"],
  resting_heart_rate: ["bpm"],
  hrv_sdnn: ["ms"],
  hrv_rmssd: ["ms"],
  respiratory_rate: ["breaths/min"],
  spo2: ["percent"],
  skin_temperature_delta: ["celsius_delta"],
  vo2_max: ["ml/kg/min"],
  sleep_core: ["min"],
  sleep_deep: ["min"],
  sleep_rem: ["min"],
  sleep_awake: ["min"],
  workout_duration: ["min"],
  weight: ["kg"],
  body_fat: ["percent"],
  core_body_temperature: ["celsius"],
  body_temperature: ["celsius"], basal_body_temperature: ["celsius"],
};

const plausibleBounds: Partial<Record<(typeof HEALTH_METRICS)[number], [number, number]>> = {
  steps: [0, 200_000], active_energy: [0, 20_000], active_minutes: [0, 1_500],
  sedentary_minutes: [0, 1_500], heart_rate: [20, 260], resting_heart_rate: [20, 220],
  active_zone_minutes: [0, 3_000], time_in_heart_rate_zone: [0, 1_500], activity_level_duration: [0, 1_500],
  distance: [0, 1_000_000], altitude_gain: [0, 100_000], swim_strokes: [0, 1_000_000],
  hrv_sdnn: [0, 1_000], hrv_rmssd: [0, 1_000], respiratory_rate: [2, 80],
  spo2: [0, 100], skin_temperature_delta: [-15, 15], vo2_max: [1, 100],
  sleep_core: [0, 1_500], sleep_deep: [0, 1_500], sleep_rem: [0, 1_500],
  sleep_awake: [0, 1_500], workout_duration: [0, 1_500], weight: [1, 500],
  body_fat: [0, 100],
  core_body_temperature: [20, 50],
  body_temperature: [20, 50], basal_body_temperature: [20, 50],
};

export const HealthObservationInputSchema = z.object({
  provider: z.enum(["apple_health", "google_health"]),
  sourceFamily: z.enum(["apple_health", "google_wearables", "google_manual", "other"]),
  sourceOriginId: z.string().trim().min(1).max(256),
  sourceApp: z.string().trim().min(1).max(120),
  deviceModel: z.string().trim().min(1).max(120).nullable().default(null),
  recordingMethod: z.enum(["passive", "active", "manual", "derived", "unknown"]),
  providerField: z.string().trim().min(1).max(160),
  measurementProtocol: z.string().trim().min(1).max(160),
  measurementWindowSeconds: z.number().int().positive().max(7 * 24 * 60 * 60).nullable().default(null),
  physiologicalContext: z.enum(["awake", "sleep", "deep_sleep", "rest", "workout", "daily", "mixed", "unknown"]),
  providerAlgorithmVersion: z.string().trim().min(1).max(80).nullable().default(null),
  externalId: z.string().trim().min(1).max(256),
  revision: z.number().int().min(0).max(1_000_000),
  metric: z.enum(HEALTH_METRICS),
  statistic: z.enum(["sample", "sum", "average", "minimum", "maximum", "duration"]),
  value: z.number().finite().nullable(),
  unit: z.string(),
  granularity: z.enum(["sample", "interval", "daily_aggregate"]),
  physicalStartAt: z.number().int().nonnegative(),
  physicalEndAt: z.number().int().nonnegative(),
  providerSessionEndAt: z.number().int().nonnegative().nullable().default(null),
  timeZoneStartId: z.string().trim().min(1).max(80).nullable().default(null),
  timeZoneEndId: z.string().trim().min(1).max(80).nullable().default(null),
  localOffsetStartMinutes: z.number().int().min(-840).max(840),
  localOffsetEndMinutes: z.number().int().min(-840).max(840),
  civilDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  capturedAt: z.number().int().nonnegative(),
  syncedAt: z.number().int().nonnegative().nullable().default(null),
  sampleCount: z.number().int().positive().nullable().default(null),
  expectedSampleCount: z.number().int().positive().nullable().default(null),
  missingReason: z.enum(MISSING_REASONS).nullable(),
  deleted: z.boolean().default(false),
  qualityFlags: z.array(z.enum([
    "partial_coverage", "off_wrist", "manual_entry", "provider_reconciled",
    "timezone_transition", "device_transition", "outlier", "source_conflict",
    "provider_estimated",
  ])).max(16).default([]),
  providerMetadata: z.record(z.union([z.string().max(160), z.number().finite(), z.boolean(), z.null()]))
    .refine((value) => Object.keys(value).length <= 24, "too_many_provider_metadata_fields").default({}),
}).strict().superRefine((value, ctx) => {
  if (value.physicalEndAt < value.physicalStartAt) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["physicalEndAt"], message: "must_not_precede_start" });
  }
  if (value.providerSessionEndAt !== null && value.providerSessionEndAt < value.physicalEndAt) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["providerSessionEndAt"], message: "must_not_precede_child_end" });
  }
  if (value.granularity !== "sample" && value.physicalEndAt === value.physicalStartAt) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["physicalEndAt"], message: "interval_requires_positive_duration" });
  }
  if (value.timeZoneStartId !== null) {
    const actualStartOffset = timeZoneOffsetMinutes(value.physicalStartAt, value.timeZoneStartId);
    if (actualStartOffset === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["timeZoneStartId"], message: "invalid_time_zone" });
    } else if (actualStartOffset !== value.localOffsetStartMinutes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["localOffsetStartMinutes"], message: "does_not_match_time_zone" });
    }
  }
  if (value.timeZoneEndId !== null) {
    const actualEndOffset = timeZoneOffsetMinutes(value.physicalEndAt, value.timeZoneEndId);
    if (actualEndOffset === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["timeZoneEndId"], message: "invalid_time_zone" });
    } else if (actualEndOffset !== value.localOffsetEndMinutes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["localOffsetEndMinutes"], message: "does_not_match_time_zone" });
    }
  }
  const expectedCivilDate = civilDateAt(value.physicalStartAt, value.localOffsetStartMinutes);
  if (value.civilDate !== expectedCivilDate) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["civilDate"], message: "does_not_match_start_and_offset" });
  }
  if (value.granularity === "daily_aggregate") {
    const localStart = value.physicalStartAt + value.localOffsetStartMinutes * 60_000;
    const localEnd = value.physicalEndAt + value.localOffsetEndMinutes * 60_000;
    const oneDay = 24 * 60 * 60 * 1000;
    if (localStart % oneDay !== 0 || localEnd - localStart !== oneDay) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["granularity"], message: "daily_aggregate_must_span_one_local_civil_day" });
    }
  }
  validateHrvProtocol(value, ctx);
  if (!unitsByMetric[value.metric].includes(value.unit)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["unit"], message: `unsupported_for_${value.metric}` });
  }
  const hasValue = value.value !== null;
  const hasMissing = value.missingReason !== null;
  if (hasValue === hasMissing) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "provide_exactly_one_of_value_or_missing_reason" });
  }
  if (value.deleted && (value.missingReason !== "deleted" || value.value !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["deleted"], message: "deleted_revision_requires_deleted_missing_reason" });
  }
  if (!value.deleted && value.missingReason === "deleted") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["missingReason"], message: "deleted_reason_requires_deleted_revision" });
  }
  if (value.value !== null) {
    const bounds = plausibleBounds[value.metric];
    if (bounds && (value.value < bounds[0] || value.value > bounds[1])) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: `implausible_for_${value.metric}` });
    }
  }
  if (value.sampleCount !== null && value.expectedSampleCount !== null && value.sampleCount > value.expectedSampleCount) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sampleCount"], message: "exceeds_expected_sample_count" });
  }
});

export type HealthObservationInput = z.infer<typeof HealthObservationInputSchema>;

function validateHrvProtocol(value: z.infer<typeof HealthObservationInputSchema>, ctx: z.RefinementCtx): void {
  const signature = `${value.provider}\u0000${value.providerField}`;
  const knownHrvFields = new Set([
    "apple_health\u0000HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
    "google_health\u0000dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds",
    "google_health\u0000dailyHeartRateVariability.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds",
    "google_health\u0000heartRateVariability.rootMeanSquareOfSuccessiveDifferencesMilliseconds",
    "google_health\u0000heartRateVariability.standardDeviationMilliseconds",
  ]);
  const isHrvMetric = value.metric === "hrv_sdnn" || value.metric === "hrv_rmssd";
  if (!isHrvMetric && !knownHrvFields.has(signature)) return;
  if (!isHrvMetric) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["metric"], message: "hrv_provider_field_requires_hrv_metric" });
    return;
  }
  if (signature === "apple_health\u0000HKQuantityTypeIdentifierHeartRateVariabilitySDNN") {
    if (value.metric !== "hrv_sdnn" || value.measurementProtocol !== "apple_sdnn_window" ||
        value.granularity !== "interval" || value.physiologicalContext === "daily") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["measurementProtocol"], message: "incompatible_apple_sdnn_protocol" });
    }
    return;
  }
  if (signature === "google_health\u0000dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds") {
    if (value.metric !== "hrv_rmssd" || value.measurementProtocol !== "google_daily_rmssd" ||
        value.granularity !== "daily_aggregate" || value.physiologicalContext !== "daily") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["measurementProtocol"], message: "incompatible_google_daily_rmssd_protocol" });
    }
    return;
  }
  if (signature === "google_health\u0000dailyHeartRateVariability.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds") {
    if (value.metric !== "hrv_rmssd" || value.measurementProtocol !== "google_daily_deep_sleep_rmssd" ||
        value.granularity !== "daily_aggregate" || value.physiologicalContext !== "deep_sleep") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["measurementProtocol"], message: "incompatible_google_deep_sleep_rmssd_protocol" });
    }
    return;
  }
  if (signature === "google_health\u0000heartRateVariability.rootMeanSquareOfSuccessiveDifferencesMilliseconds") {
    if (value.metric !== "hrv_rmssd" || value.measurementProtocol !== "google_intraday_rmssd" ||
        value.granularity !== "sample" || value.physiologicalContext === "daily" ||
        value.physiologicalContext === "deep_sleep") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["measurementProtocol"], message: "incompatible_google_intraday_rmssd_protocol" });
    }
    return;
  }
  if (signature === "google_health\u0000heartRateVariability.standardDeviationMilliseconds") {
    if (value.metric !== "hrv_sdnn" || value.measurementProtocol !== "google_intraday_sdnn" ||
        value.granularity !== "sample" || value.physiologicalContext === "daily" ||
        value.physiologicalContext === "deep_sleep") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["measurementProtocol"], message: "incompatible_google_intraday_sdnn_protocol" });
    }
    return;
  }
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["providerField"], message: "unsupported_hrv_provider_field" });
}

export function validateHealthObservation(input: unknown, now = Date.now()) {
  const result = HealthObservationInputSchema.safeParse(input);
  if (!result.success) return result;
  const maximumFuture = now + 24 * 60 * 60 * 1000;
  if (result.data.physicalEndAt > maximumFuture || result.data.capturedAt > maximumFuture) {
    return {
      success: false as const,
      error: new z.ZodError([{ code: z.ZodIssueCode.custom, path: ["physicalEndAt"], message: "future_observation" }]),
    };
  }
  return result;
}

export function civilDateAt(timestamp: number, offsetMinutes: number): string {
  return new Date(timestamp + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

export function timeZoneOffsetMinutes(timestamp: number, timeZoneId: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZoneId,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(timestamp));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const representedAsUTC = Date.UTC(
      Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute), Number(values.second)
    );
    return Math.round((representedAsUTC - Math.floor(timestamp / 1000) * 1000) / 60_000);
  } catch {
    return null;
  }
}

export async function observationDigest(value: HealthObservationInput): Promise<string> {
  const canonical = JSON.stringify(value);
  const bytes = new TextEncoder().encode(canonical);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface DailyReconciliationResult {
  selected: HealthObservationInput[];
  unresolved: Array<{
    metric: HealthObservationInput["metric"];
    civilDate: string;
    providers: string[];
    reason: "source_preference_required" | "source_lineage_preference_required";
  }>;
}

/**
 * Selects one source for each daily aggregate. It never adds overlapping
 * Apple and Google totals. Cross-provider groups fail closed until the user
 * or a metric-specific product rule supplies a preferred provider.
 */
export function reconcileDailyAggregates(
  observations: HealthObservationInput[],
  preferredProviderByMetric: Partial<Record<HealthObservationInput["metric"], HealthObservationInput["provider"]>> = {},
  preferredSourceOriginByMetric: Partial<Record<HealthObservationInput["metric"], string>> = {}
): DailyReconciliationResult {
  const latest = latestObservationRevisions(observations);
  const groups = new Map<string, HealthObservationInput[]>();
  const selected: HealthObservationInput[] = [];
  for (const observation of latest) {
    if (observation.deleted || observation.value === null) continue;
    if (observation.granularity !== "daily_aggregate") {
      selected.push(observation);
      continue;
    }
    const key = [observation.metric, observation.civilDate, observation.statistic,
      observation.measurementProtocol, observation.physiologicalContext].join("\u0000");
    groups.set(key, [...(groups.get(key) ?? []), observation]);
  }

  const unresolved: DailyReconciliationResult["unresolved"] = [];
  for (const group of groups.values()) {
    const providers = [...new Set(group.map((item) => item.provider))];
    const preferred = preferredProviderByMetric[group[0].metric];
    if (providers.length > 1 && !preferred) {
      unresolved.push({
        metric: group[0].metric,
        civilDate: group[0].civilDate,
        providers,
        reason: "source_preference_required",
      });
      continue;
    }
    const eligible = preferred ? group.filter((item) => item.provider === preferred) : group;
    if (eligible.length === 0) {
      unresolved.push({
        metric: group[0].metric,
        civilDate: group[0].civilDate,
        providers,
        reason: "source_preference_required",
      });
      continue;
    }
    const origins = [...new Set(eligible.map((item) => item.sourceOriginId))];
    const preferredOrigin = preferredSourceOriginByMetric[group[0].metric];
    if (origins.length > 1 && !preferredOrigin) {
      unresolved.push({
        metric: group[0].metric,
        civilDate: group[0].civilDate,
        providers,
        reason: "source_lineage_preference_required",
      });
      continue;
    }
    const lineageEligible = preferredOrigin
      ? eligible.filter((item) => item.sourceOriginId === preferredOrigin)
      : eligible;
    if (lineageEligible.length === 0) {
      unresolved.push({
        metric: group[0].metric,
        civilDate: group[0].civilDate,
        providers,
        reason: "source_lineage_preference_required",
      });
      continue;
    }
    selected.push([...lineageEligible].sort(compareObservationQuality)[0]);
  }
  return { selected, unresolved };
}

/** Keeps only the highest revision in each provider/external-id chain. */
export function latestObservationRevisions(observations: HealthObservationInput[]): HealthObservationInput[] {
  const latest = new Map<string, HealthObservationInput>();
  for (const observation of observations) {
    const key = `${observation.provider}\u0000${observation.externalId}\u0000${observation.providerField}`;
    const current = latest.get(key);
    if (!current || observation.revision > current.revision) latest.set(key, observation);
  }
  return [...latest.values()];
}

function compareObservationQuality(a: HealthObservationInput, b: HealthObservationInput): number {
  const coverage = (item: HealthObservationInput) =>
    item.sampleCount !== null && item.expectedSampleCount !== null
      ? item.sampleCount / item.expectedSampleCount
      : 0;
  const coverageDifference = coverage(b) - coverage(a);
  if (coverageDifference !== 0) return coverageDifference;
  const methodRank = (method: HealthObservationInput["recordingMethod"]) =>
    ({ passive: 4, active: 3, derived: 2, manual: 1, unknown: 0 })[method];
  const methodDifference = methodRank(b.recordingMethod) - methodRank(a.recordingMethod);
  if (methodDifference !== 0) return methodDifference;
  return b.capturedAt - a.capturedAt || a.externalId.localeCompare(b.externalId);
}
