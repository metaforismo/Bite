import { z } from "zod";
import { civilDateAt, validateHealthObservation, type HealthObservationInput } from "./observations";
import type { GoogleHealthSyncDataType } from "./google-health-api";

const DataSourceSchema = z.object({
  recordingMethod: z.string().optional(),
  device: z.object({
    formFactor: z.string().optional(),
    manufacturer: z.string().optional(),
    displayName: z.string().optional(),
  }).passthrough().optional(),
  application: z.object({
    packageName: z.string().optional(),
    webClientId: z.string().optional(),
    googleWebClientId: z.string().optional(),
  }).passthrough().optional(),
  platform: z.string().optional(),
}).passthrough();

const IntervalSchema = z.object({
  startTime: z.string().min(1),
  startUtcOffset: z.string().min(1),
  endTime: z.string().min(1),
  endUtcOffset: z.string().min(1),
}).passthrough();
const SampleTimeSchema = z.object({
  physicalTime: z.string().min(1),
  utcOffset: z.string().min(1),
}).passthrough();
const BaseSchema = z.object({
  name: z.string().min(1).optional(),
  dataSource: DataSourceSchema.optional(),
}).passthrough();
const Int64Schema = z.string().regex(/^-?\d+$/).transform((value, ctx) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "unsafe_int64" });
    return z.NEVER;
  }
  return parsed;
});

export class GoogleHealthMappingError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "GoogleHealthMappingError";
  }
}

export interface GoogleCivilObservationInput {
  provider: "google_health"; sourceFamily: HealthObservationInput["sourceFamily"];
  sourceOriginId: string; sourceApp: string; deviceModel: string | null;
  recordingMethod: HealthObservationInput["recordingMethod"];
  providerField: string; measurementProtocol: string;
  physiologicalContext: HealthObservationInput["physiologicalContext"];
  providerAlgorithmVersion: string | null; externalId: string; revision: number;
  metric: HealthObservationInput["metric"]; statistic: HealthObservationInput["statistic"];
  value: number | null; unit: string; civilDate: string; syncedAt: number;
  missingReason: HealthObservationInput["missingReason"]; deleted: boolean;
  qualityFlags: HealthObservationInput["qualityFlags"];
}

export async function mapGoogleHealthCivilDataPoint(
  dataType: "daily-resting-heart-rate" | "daily-heart-rate-variability", raw: unknown, syncedAt: number
): Promise<GoogleCivilObservationInput[]> {
  const base = BaseSchema.safeParse(raw);
  if (!base.success) throw new GoogleHealthMappingError("invalid_data_point");
  const common = await commonFields(base.data, syncedAt);
  const dateSchema = z.object({ year: z.number().int(), month: z.number().int(), day: z.number().int() });
  const facts: Array<Pick<GoogleCivilObservationInput, "providerField" | "measurementProtocol" | "physiologicalContext" | "providerAlgorithmVersion" | "metric" | "statistic" | "value" | "unit">> = [];
  let date: string;
  if (dataType === "daily-resting-heart-rate") {
    const parsed = z.object({ dailyRestingHeartRate: z.object({ date: dateSchema, beatsPerMinute: Int64Schema,
      dailyRestingHeartRateMetadata: z.object({ calculationMethod: z.string().optional() }).passthrough().optional(),
    }).passthrough() }).passthrough().safeParse(raw);
    if (!parsed.success) throw new GoogleHealthMappingError("invalid_daily_resting_heart_rate");
    date = civilDate(parsed.data.dailyRestingHeartRate.date);
    const method = parsed.data.dailyRestingHeartRate.dailyRestingHeartRateMetadata?.calculationMethod ?? "UNSPECIFIED";
    facts.push({ providerField: "dailyRestingHeartRate.beatsPerMinute", measurementProtocol: `google_daily_rhr_${method.toLowerCase()}`,
      physiologicalContext: method === "WITH_SLEEP" ? "sleep" : "daily", metric: "resting_heart_rate", statistic: "average",
      value: parsed.data.dailyRestingHeartRate.beatsPerMinute, unit: "bpm", providerAlgorithmVersion: null });
  } else {
    const parsed = z.object({ dailyHeartRateVariability: z.object({ date: dateSchema,
      averageHeartRateVariabilityMilliseconds: z.number().finite().optional(),
      deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds: z.number().finite().optional(),
    }).passthrough() }).passthrough().safeParse(raw);
    if (!parsed.success) throw new GoogleHealthMappingError("invalid_daily_hrv");
    date = civilDate(parsed.data.dailyHeartRateVariability.date);
    const value = parsed.data.dailyHeartRateVariability;
    if (value.averageHeartRateVariabilityMilliseconds !== undefined) facts.push({
      providerField: "dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds", measurementProtocol: "google_daily_rmssd",
      physiologicalContext: "daily", metric: "hrv_rmssd", statistic: "average", value: value.averageHeartRateVariabilityMilliseconds,
      unit: "ms", providerAlgorithmVersion: null,
    });
    if (value.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds !== undefined) facts.push({
      providerField: "dailyHeartRateVariability.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds",
      measurementProtocol: "google_daily_deep_sleep_rmssd", physiologicalContext: "deep_sleep", metric: "hrv_rmssd",
      statistic: "average", value: value.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds, unit: "ms", providerAlgorithmVersion: null,
    });
    if (facts.length === 0) throw new GoogleHealthMappingError("daily_hrv_has_no_supported_fields");
  }
  const id = base.data.name ?? `google-health:${dataType}:${await sha256(`${common.sourceOriginId}\u0000${date}`)}`;
  return facts.map((fact) => ({ ...common, ...fact, externalId: id, revision: 0, civilDate: date, syncedAt,
    missingReason: null, deleted: false, qualityFlags: [] }));
}

function civilDate(value: { year: number; month: number; day: number }): string {
  const result = `${String(value.year).padStart(4, "0")}-${String(value.month).padStart(2, "0")}-${String(value.day).padStart(2, "0")}`;
  const parsed = new Date(`${result}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== result) throw new GoogleHealthMappingError("invalid_civil_date");
  return result;
}

export async function mapGoogleHealthDataPoint(
  dataType: GoogleHealthSyncDataType,
  raw: unknown,
  syncedAt: number
): Promise<HealthObservationInput[]> {
  const base = BaseSchema.safeParse(raw);
  if (!base.success) throw new GoogleHealthMappingError("invalid_data_point");
  const common = await commonFields(base.data, syncedAt);
  let candidates: HealthObservationInput[] = [];
  switch (dataType) {
    case "steps": {
      const parsed = z.object({ steps: z.object({ interval: IntervalSchema, count: Int64Schema }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_steps");
      candidates = [intervalObservation(common, parsed.data.steps.interval, {
        providerField: "steps.count", measurementProtocol: "google_raw_interval_count",
        metric: "steps", statistic: "sum", value: parsed.data.steps.count, unit: "count",
        physiologicalContext: "mixed",
      })];
      break;
    }
    case "heart-rate": {
      const parsed = z.object({ heartRate: z.object({
        sampleTime: SampleTimeSchema,
        beatsPerMinute: Int64Schema,
        metadata: z.object({ motionContext: z.string().optional(), sensorLocation: z.string().optional() }).passthrough().optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_heart_rate");
      const context = parsed.data.heartRate.metadata?.motionContext === "SEDENTARY"
        ? "rest" as const
        : parsed.data.heartRate.metadata?.motionContext === "ACTIVE" ? "awake" as const : "unknown" as const;
      candidates = [sampleObservation(common, parsed.data.heartRate.sampleTime, {
        providerField: "heartRate.beatsPerMinute", measurementProtocol: "google_raw_instantaneous_heart_rate",
        metric: "heart_rate", value: parsed.data.heartRate.beatsPerMinute, unit: "bpm",
        physiologicalContext: context,
      })];
      break;
    }
    case "weight": {
      const parsed = z.object({ weight: z.object({ sampleTime: SampleTimeSchema, weightGrams: z.number().finite() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_weight");
      candidates = [sampleObservation(common, parsed.data.weight.sampleTime, {
        providerField: "weight.weightGrams", measurementProtocol: "google_raw_weight_measurement",
        metric: "weight", value: parsed.data.weight.weightGrams / 1_000, unit: "kg",
        physiologicalContext: "unknown",
      })];
      break;
    }
    case "body-fat": {
      const parsed = z.object({ bodyFat: z.object({ sampleTime: SampleTimeSchema, percentage: z.number().finite() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_body_fat");
      candidates = [sampleObservation(common, parsed.data.bodyFat.sampleTime, {
        providerField: "bodyFat.percentage", measurementProtocol: "google_raw_body_fat_percentage",
        metric: "body_fat", value: parsed.data.bodyFat.percentage, unit: "percent",
        physiologicalContext: "unknown",
      })];
      break;
    }
    case "sleep": {
      const stage = z.object({
        startTime: z.string().min(1), startUtcOffset: z.string().min(1),
        endTime: z.string().min(1), endUtcOffset: z.string().min(1),
        type: z.enum(["AWAKE", "LIGHT", "DEEP", "REM", "ASLEEP", "RESTLESS"]),
      }).passthrough();
      const parsed = z.object({ sleep: z.object({
        interval: IntervalSchema,
        type: z.enum(["SLEEP_TYPE_UNSPECIFIED", "CLASSIC", "STAGES"]).optional(),
        stages: z.array(stage).max(10_000).default([]),
        metadata: z.object({
          externalId: z.string().optional(), manuallyEdited: z.boolean().optional(),
          nap: z.boolean().optional(),
          stagesStatus: z.enum([
            "STAGES_STATE_UNSPECIFIED", "REJECTED_COVERAGE", "REJECTED_MAX_GAP",
            "REJECTED_START_GAP", "REJECTED_END_GAP", "REJECTED_NAP",
            "REJECTED_SERVER", "TIMEOUT", "SUCCEEDED", "PROCESSING_INTERNAL_ERROR",
          ]).optional(),
        }).passthrough().optional(),
        summary: z.object({
          minutesInSleepPeriod: Int64Schema.optional(), minutesAfterWakeUp: Int64Schema.optional(),
          minutesToFallAsleep: Int64Schema.optional(), minutesAsleep: Int64Schema.optional(),
          minutesAwake: Int64Schema.optional(),
        }).passthrough().optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_sleep");
      const mapped: HealthObservationInput[] = [];
      const sessionID = parsed.data.sleep.metadata?.externalId ?? base.data.name;
      const status = parsed.data.sleep.metadata?.stagesStatus ?? "STAGES_STATE_UNSPECIFIED";
      const isNap = parsed.data.sleep.metadata?.nap === true || status === "REJECTED_NAP";
      const minutesAsleep = parsed.data.sleep.summary?.minutesAsleep;
      // The provider summary is authoritative for total time asleep and remains
      // useful for classic/no-stage sessions and naps. It is deliberately a
      // different protocol from stage segments so totals are never added twice.
      if (minutesAsleep !== undefined) {
        const summary = intervalObservation(common, parsed.data.sleep.interval, {
          providerField: "sleep.summary.minutesAsleep",
          measurementProtocol: isNap ? "google_sleep_nap_summary" : "google_sleep_session_summary",
          metric: "sleep_core", statistic: "duration", value: minutesAsleep, unit: "min",
          physiologicalContext: "sleep",
        });
        summary.externalId = sessionID
          ? `google-sleep-summary:${await sha256(sessionID)}`
          : `google-sleep-summary:${await sha256(JSON.stringify(parsed.data.sleep.interval))}`;
        summary.providerAlgorithmVersion = `stages_status:${status.toLowerCase()}`;
        if (parsed.data.sleep.metadata?.manuallyEdited) summary.qualityFlags = ["manual_entry"];
        mapped.push(summary);
      }
      for (const segment of parsed.data.sleep.stages) {
        const metric = sleepMetric(segment.type);
        if (!metric) continue;
        const value = intervalObservation(common, segment, {
          providerField: `sleep.stages.${segment.type.toLowerCase()}`,
          measurementProtocol: "google_raw_sleep_stage_segment",
          metric, statistic: "duration", value: positiveDurationSeconds(timestamp(segment.startTime), timestamp(segment.endTime)) / 60,
          unit: "min", physiologicalContext: segment.type === "DEEP" ? "deep_sleep" : "sleep",
        });
        value.providerSessionEndAt = timestamp(parsed.data.sleep.interval.endTime);
        if (sessionID) value.externalId = `google-sleep-stage:${await sha256(JSON.stringify({
          sessionID, startTime: segment.startTime, endTime: segment.endTime, type: segment.type,
        }))}`;
        if (parsed.data.sleep.metadata?.manuallyEdited) {
          value.qualityFlags = ["manual_entry"];
        }
        mapped.push(value);
      }
      if (mapped.length === 0) throw new GoogleHealthMappingError("sleep_has_no_supported_summary_or_stages");
      candidates = mapped;
      break;
    }
  }
  const result: HealthObservationInput[] = [];
  for (const candidate of candidates) {
    const withIdentity = candidate.externalId === "pending"
      ? { ...candidate, externalId: await externalId(dataType, base.data.name, candidate) }
      : candidate;
    const validated = validateHealthObservation(withIdentity, syncedAt);
    if (!validated.success) throw new GoogleHealthMappingError("invalid_normalized_observation");
    result.push(validated.data);
  }
  return result;
}

function sleepMetric(type: string): HealthObservationInput["metric"] | null {
  switch (type) {
    case "LIGHT": case "ASLEEP": case "RESTLESS": return "sleep_core";
    case "DEEP": return "sleep_deep";
    case "REM": return "sleep_rem";
    case "AWAKE": return "sleep_awake";
    default: return null;
  }
}

async function commonFields(base: z.infer<typeof BaseSchema>, syncedAt: number) {
  const source = base.dataSource;
  const recordingMethods: Record<string, HealthObservationInput["recordingMethod"]> = {
    PASSIVELY_MEASURED: "passive", ACTIVELY_MEASURED: "active", MANUAL: "manual", DERIVED: "derived",
  };
  const recordingMethod = recordingMethods[source?.recordingMethod ?? ""] ?? "unknown";
  const signature = JSON.stringify({
    platform: source?.platform ?? null,
    recordingMethod: source?.recordingMethod ?? null,
    formFactor: source?.device?.formFactor ?? null,
    manufacturer: source?.device?.manufacturer ?? null,
    displayName: source?.device?.displayName ?? null,
    packageName: source?.application?.packageName ?? null,
    webClientId: source?.application?.webClientId ?? null,
    googleWebClientId: source?.application?.googleWebClientId ?? null,
  });
  const sourceOriginId = `google-source:${await sha256(signature)}`;
  return {
    provider: "google_health" as const,
    sourceFamily: recordingMethod === "manual"
      ? "google_manual" as const
      : source?.platform === "FITBIT" || ["FITNESS_BAND", "WATCH", "RING", "CHEST_STRAP", "SCALE"].includes(source?.device?.formFactor ?? "")
        ? "google_wearables" as const : "other" as const,
    sourceOriginId,
    sourceApp: truncate(source?.application?.packageName ?? "Google Health", 120),
    deviceModel: source?.device?.displayName ? truncate(source.device.displayName, 120) : null,
    recordingMethod,
    providerAlgorithmVersion: null,
    revision: 0,
    syncedAt,
    sampleCount: 1,
    expectedSampleCount: 1,
    missingReason: null,
    deleted: false,
    qualityFlags: [] as HealthObservationInput["qualityFlags"],
  };
}

type Common = Awaited<ReturnType<typeof commonFields>>;

function intervalObservation(common: Common, interval: z.infer<typeof IntervalSchema>, fields: {
  providerField: string; measurementProtocol: string; metric: HealthObservationInput["metric"];
  statistic: HealthObservationInput["statistic"]; value: number; unit: string;
  physiologicalContext: HealthObservationInput["physiologicalContext"];
}): HealthObservationInput {
  const start = timestamp(interval.startTime);
  const end = timestamp(interval.endTime);
  const startOffset = offsetMinutes(interval.startUtcOffset);
  const endOffset = offsetMinutes(interval.endUtcOffset);
  return {
    ...common, ...fields, externalId: "pending", granularity: "interval",
    measurementWindowSeconds: positiveDurationSeconds(start, end),
    providerSessionEndAt: null,
    physicalStartAt: start, physicalEndAt: end,
    timeZoneStartId: null, timeZoneEndId: null,
    localOffsetStartMinutes: startOffset, localOffsetEndMinutes: endOffset,
    civilDate: civilDateAt(start, startOffset), capturedAt: end,
  };
}

function sampleObservation(common: Common, sampleTime: z.infer<typeof SampleTimeSchema>, fields: {
  providerField: string; measurementProtocol: string; metric: HealthObservationInput["metric"];
  value: number; unit: string; physiologicalContext: HealthObservationInput["physiologicalContext"];
}): HealthObservationInput {
  const at = timestamp(sampleTime.physicalTime);
  const offset = offsetMinutes(sampleTime.utcOffset);
  return {
    ...common, ...fields, externalId: "pending", statistic: "sample", granularity: "sample",
    measurementWindowSeconds: null, physicalStartAt: at, physicalEndAt: at,
    providerSessionEndAt: null,
    timeZoneStartId: null, timeZoneEndId: null,
    localOffsetStartMinutes: offset, localOffsetEndMinutes: offset,
    civilDate: civilDateAt(at, offset), capturedAt: at,
  };
}

async function externalId(dataType: GoogleHealthSyncDataType, name: string | undefined, observation: HealthObservationInput): Promise<string> {
  if (name) return name.length <= 256 ? name : `google-name:${await sha256(name)}`;
  const naturalKey = JSON.stringify({
    dataType,
    sourceOriginId: observation.sourceOriginId,
    physicalStartAt: observation.physicalStartAt,
    physicalEndAt: observation.physicalEndAt,
  });
  return `google-health:${dataType}:${await sha256(naturalKey)}`;
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new GoogleHealthMappingError("invalid_timestamp");
  return parsed;
}

function offsetMinutes(value: string): number {
  const match = /^(-?\d+(?:\.\d+)?)s$/.exec(value);
  if (!match) throw new GoogleHealthMappingError("invalid_utc_offset");
  const seconds = Number(match[1]);
  const minutes = seconds / 60;
  if (!Number.isInteger(minutes) || minutes < -840 || minutes > 840) {
    throw new GoogleHealthMappingError("unsupported_utc_offset_precision");
  }
  return minutes;
}

function positiveDurationSeconds(start: number, end: number): number {
  const seconds = (end - start) / 1_000;
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 7 * 24 * 60 * 60) {
    throw new GoogleHealthMappingError("invalid_measurement_window");
  }
  return seconds;
}

async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function truncate(value: string, maximum: number): string {
  return value.slice(0, maximum);
}
