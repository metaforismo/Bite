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

export async function mapGoogleHealthDataPoint(
  dataType: GoogleHealthSyncDataType,
  raw: unknown,
  syncedAt: number
): Promise<HealthObservationInput> {
  const base = BaseSchema.safeParse(raw);
  if (!base.success) throw new GoogleHealthMappingError("invalid_data_point");
  const common = await commonFields(base.data, syncedAt);
  let candidate: HealthObservationInput;
  switch (dataType) {
    case "steps": {
      const parsed = z.object({ steps: z.object({ interval: IntervalSchema, count: Int64Schema }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_steps");
      candidate = intervalObservation(common, parsed.data.steps.interval, {
        providerField: "steps.count", measurementProtocol: "google_raw_interval_count",
        metric: "steps", statistic: "sum", value: parsed.data.steps.count, unit: "count",
        physiologicalContext: "mixed",
      });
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
      candidate = sampleObservation(common, parsed.data.heartRate.sampleTime, {
        providerField: "heartRate.beatsPerMinute", measurementProtocol: "google_raw_instantaneous_heart_rate",
        metric: "heart_rate", value: parsed.data.heartRate.beatsPerMinute, unit: "bpm",
        physiologicalContext: context,
      });
      break;
    }
    case "weight": {
      const parsed = z.object({ weight: z.object({ sampleTime: SampleTimeSchema, weightGrams: z.number().finite() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_weight");
      candidate = sampleObservation(common, parsed.data.weight.sampleTime, {
        providerField: "weight.weightGrams", measurementProtocol: "google_raw_weight_measurement",
        metric: "weight", value: parsed.data.weight.weightGrams / 1_000, unit: "kg",
        physiologicalContext: "unknown",
      });
      break;
    }
    case "body-fat": {
      const parsed = z.object({ bodyFat: z.object({ sampleTime: SampleTimeSchema, percentage: z.number().finite() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_body_fat");
      candidate = sampleObservation(common, parsed.data.bodyFat.sampleTime, {
        providerField: "bodyFat.percentage", measurementProtocol: "google_raw_body_fat_percentage",
        metric: "body_fat", value: parsed.data.bodyFat.percentage, unit: "percent",
        physiologicalContext: "unknown",
      });
      break;
    }
  }
  const withIdentity = { ...candidate, externalId: await externalId(dataType, base.data.name, candidate) };
  const validated = validateHealthObservation(withIdentity, syncedAt);
  if (!validated.success) throw new GoogleHealthMappingError("invalid_normalized_observation");
  return validated.data;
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
