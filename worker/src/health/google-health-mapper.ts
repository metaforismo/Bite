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
  providerMetadata: HealthObservationInput["providerMetadata"];
}

export async function mapGoogleHealthCivilDataPoint(
  dataType: Extract<GoogleHealthSyncDataType, `daily-${string}`>, raw: unknown, syncedAt: number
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
    if (dataType === "daily-oxygen-saturation") {
      const parsed = z.object({ dailyOxygenSaturation: z.object({ date: dateSchema, averagePercentage: z.number().finite(),
        lowerBoundPercentage: z.number().finite(), upperBoundPercentage: z.number().finite(), standardDeviationPercentage: z.number().finite().optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_daily_oxygen_saturation");
      date = civilDate(parsed.data.dailyOxygenSaturation.date);
      const v = parsed.data.dailyOxygenSaturation;
      if (v.averagePercentage < 0 || v.averagePercentage > 100 || v.lowerBoundPercentage < 0 || v.upperBoundPercentage > 100 ||
          v.lowerBoundPercentage > v.averagePercentage || v.averagePercentage > v.upperBoundPercentage ||
          (v.standardDeviationPercentage !== undefined && v.standardDeviationPercentage < 0)) {
        throw new GoogleHealthMappingError("invalid_daily_oxygen_saturation_semantics");
      }
      facts.push({ providerField: "dailyOxygenSaturation.averagePercentage", measurementProtocol: "google_daily_sleep_spo2_average",
        physiologicalContext: "sleep", metric: "spo2", statistic: "average", value: v.averagePercentage, unit: "percent", providerAlgorithmVersion: null });
      return civilFacts(common, facts, base.data.name, dataType, date, syncedAt, {
        lowerConfidenceBoundPercentage: v.lowerBoundPercentage, upperConfidenceBoundPercentage: v.upperBoundPercentage,
        trailingAverageStandardDeviationPercentage: v.standardDeviationPercentage ?? null,
      });
    }
    if (dataType === "daily-respiratory-rate") {
      const parsed = z.object({ dailyRespiratoryRate: z.object({ date: dateSchema, breathsPerMinute: z.number().finite() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_daily_respiratory_rate");
      if (parsed.data.dailyRespiratoryRate.breathsPerMinute < 2 || parsed.data.dailyRespiratoryRate.breathsPerMinute > 80) {
        throw new GoogleHealthMappingError("invalid_daily_respiratory_rate_semantics");
      }
      date = civilDate(parsed.data.dailyRespiratoryRate.date);
      facts.push({ providerField: "dailyRespiratoryRate.breathsPerMinute", measurementProtocol: "google_daily_main_sleep_respiratory_rate",
        physiologicalContext: "sleep", metric: "respiratory_rate", statistic: "average", value: parsed.data.dailyRespiratoryRate.breathsPerMinute,
        unit: "breaths/min", providerAlgorithmVersion: null });
      return civilFacts(common, facts, base.data.name, dataType, date, syncedAt, {});
    }
    if (dataType === "daily-sleep-temperature-derivations") {
      const parsed = z.object({ dailySleepTemperatureDerivations: z.object({ date: dateSchema, nightlyTemperatureCelsius: z.number().finite(),
        baselineTemperatureCelsius: z.number().finite().optional(), relativeNightlyStddev30dCelsius: z.number().finite().optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_daily_sleep_temperature_derivations");
      const v = parsed.data.dailySleepTemperatureDerivations; date = civilDate(v.date);
      if (v.baselineTemperatureCelsius === undefined) throw new GoogleHealthMappingError("sleep_temperature_missing_baseline");
      if (v.nightlyTemperatureCelsius < 0 || v.nightlyTemperatureCelsius > 50 || v.baselineTemperatureCelsius < 0 ||
          v.baselineTemperatureCelsius > 50 || (v.relativeNightlyStddev30dCelsius !== undefined && v.relativeNightlyStddev30dCelsius < 0)) {
        throw new GoogleHealthMappingError("invalid_daily_sleep_temperature_semantics");
      }
      facts.push({ providerField: "dailySleepTemperatureDerivations.nightlyTemperatureCelsius-minus-baselineTemperatureCelsius",
        measurementProtocol: "google_nightly_skin_temperature_minus_30d_median_baseline", physiologicalContext: "sleep",
        metric: "skin_temperature_delta", statistic: "average", value: v.nightlyTemperatureCelsius - v.baselineTemperatureCelsius,
        unit: "celsius_delta", providerAlgorithmVersion: null });
      return civilFacts(common, facts, base.data.name, dataType, date, syncedAt, {
        nightlyTemperatureCelsius: v.nightlyTemperatureCelsius, baselineTemperatureCelsius: v.baselineTemperatureCelsius,
        relativeNightlyStddev30dCelsius: v.relativeNightlyStddev30dCelsius ?? null,
      });
    }
    if (dataType === "daily-vo2-max") {
      const parsed = z.object({ dailyVo2Max: z.object({ date: dateSchema, vo2Max: z.number().finite(), estimated: z.boolean().optional(),
        cardioFitnessLevel: z.string().max(80).optional(), vo2MaxCovariance: z.number().finite().optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_daily_vo2_max");
      const v = parsed.data.dailyVo2Max; date = civilDate(v.date);
      if (v.vo2Max < 1 || v.vo2Max > 100 || (v.vo2MaxCovariance !== undefined && v.vo2MaxCovariance < 0)) {
        throw new GoogleHealthMappingError("invalid_daily_vo2_max_semantics");
      }
      facts.push({ providerField: "dailyVo2Max.vo2Max", measurementProtocol: "google_daily_vo2_max", physiologicalContext: "daily",
        metric: "vo2_max", statistic: "average", value: v.vo2Max, unit: "ml/kg/min", providerAlgorithmVersion: null });
      return civilFacts(common, facts, base.data.name, dataType, date, syncedAt, {
        providerEstimated: v.estimated ?? false, cardioFitnessLevel: v.cardioFitnessLevel ?? null, vo2MaxCovariance: v.vo2MaxCovariance ?? null,
      }, v.estimated ? ["provider_estimated"] : []);
    }
    if (dataType !== "daily-heart-rate-variability") throw new GoogleHealthMappingError("unsupported_daily_data_type");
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
  return civilFacts(common, facts, base.data.name, dataType, date, syncedAt, {});
}

async function civilFacts(common: Awaited<ReturnType<typeof commonFields>>, facts: Array<Pick<GoogleCivilObservationInput,
  "providerField" | "measurementProtocol" | "physiologicalContext" | "providerAlgorithmVersion" | "metric" | "statistic" | "value" | "unit">>,
  name: string | undefined, dataType: string, date: string, syncedAt: number, providerMetadata: HealthObservationInput["providerMetadata"],
  qualityFlags: HealthObservationInput["qualityFlags"] = []): Promise<GoogleCivilObservationInput[]> {
  const id = name
    ? name.length <= 256 ? name : `google-name:${await sha256(name)}`
    : `google-health:${dataType}:${await sha256(`${common.sourceOriginId}\u0000${date}`)}`;
  return facts.map((fact) => ({ ...common, ...fact, externalId: id, revision: 0, civilDate: date, syncedAt,
    missingReason: null, deleted: false, qualityFlags, providerMetadata }));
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
    case "heart-rate-variability": {
      const parsed = z.object({ heartRateVariability: z.object({ sampleTime: SampleTimeSchema,
        rootMeanSquareOfSuccessiveDifferencesMilliseconds: z.number().finite().optional(),
        standardDeviationMilliseconds: z.number().finite().optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_heart_rate_variability");
      const v = parsed.data.heartRateVariability;
      if (v.rootMeanSquareOfSuccessiveDifferencesMilliseconds !== undefined) candidates.push(sampleObservation(common, v.sampleTime, {
        providerField: "heartRateVariability.rootMeanSquareOfSuccessiveDifferencesMilliseconds", measurementProtocol: "google_intraday_rmssd",
        metric: "hrv_rmssd", value: v.rootMeanSquareOfSuccessiveDifferencesMilliseconds, unit: "ms", physiologicalContext: "unknown",
      }));
      if (v.standardDeviationMilliseconds !== undefined) candidates.push(sampleObservation(common, v.sampleTime, {
        providerField: "heartRateVariability.standardDeviationMilliseconds", measurementProtocol: "google_intraday_sdnn",
        metric: "hrv_sdnn", value: v.standardDeviationMilliseconds, unit: "ms", physiologicalContext: "unknown",
      }));
      if (candidates.length === 0) throw new GoogleHealthMappingError("heart_rate_variability_has_no_supported_fields");
      break;
    }
    case "oxygen-saturation": {
      const parsed = z.object({ oxygenSaturation: z.object({ sampleTime: SampleTimeSchema, percentage: z.number().finite() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_oxygen_saturation");
      candidates = [sampleObservation(common, parsed.data.oxygenSaturation.sampleTime, { providerField: "oxygenSaturation.percentage",
        measurementProtocol: "google_instantaneous_spo2", metric: "spo2", value: parsed.data.oxygenSaturation.percentage,
        unit: "percent", physiologicalContext: "unknown" })];
      break;
    }
    case "respiratory-rate-sleep-summary": {
      const stats = z.object({ breathsPerMinute: z.number().finite().min(2).max(80), standardDeviation: z.number().finite().nonnegative().optional(), signalToNoise: z.number().finite().nonnegative().optional() }).passthrough();
      const parsed = z.object({ respiratoryRateSleepSummary: z.object({ sampleTime: SampleTimeSchema, fullSleepStats: stats,
        deepSleepStats: stats.optional(), lightSleepStats: stats.optional(), remSleepStats: stats.optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_respiratory_rate_sleep_summary");
      const v = parsed.data.respiratoryRateSleepSummary;
      for (const [field, protocol, context] of [
        ["fullSleepStats", "full", "sleep"], ["deepSleepStats", "deep", "deep_sleep"],
        ["lightSleepStats", "light", "sleep"], ["remSleepStats", "rem", "sleep"],
      ] as const) {
        const value = v[field]; if (!value) continue;
        const observation = sampleObservation(common, v.sampleTime, { providerField: `respiratoryRateSleepSummary.${field}.breathsPerMinute`,
          measurementProtocol: `google_sleep_respiratory_rate_${protocol}`, metric: "respiratory_rate", value: value.breathsPerMinute,
          unit: "breaths/min", physiologicalContext: context });
        observation.statistic = "average";
        observation.providerMetadata = { standardDeviation: value.standardDeviation ?? null, signalToNoise: value.signalToNoise ?? null };
        candidates.push(observation);
      }
      break;
    }
    case "run-vo2-max": {
      const parsed = z.object({ runVo2Max: z.object({ sampleTime: SampleTimeSchema, runVo2Max: z.number().finite() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_run_vo2_max");
      candidates = [sampleObservation(common, parsed.data.runVo2Max.sampleTime, { providerField: "runVo2Max.runVo2Max",
        measurementProtocol: "google_run_vo2_max", metric: "vo2_max", value: parsed.data.runVo2Max.runVo2Max,
        unit: "ml/kg/min", physiologicalContext: "workout" })];
      break;
    }
    case "vo2-max": {
      const parsed = z.object({ vo2Max: z.object({ sampleTime: SampleTimeSchema, vo2Max: z.number().finite(), measurementMethod: z.string().max(80).optional() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_vo2_max");
      const method = parsed.data.vo2Max.measurementMethod ?? "MEASUREMENT_METHOD_UNSPECIFIED";
      const observation = sampleObservation(common, parsed.data.vo2Max.sampleTime, { providerField: "vo2Max.vo2Max",
        measurementProtocol: `google_vo2_max_${safeEnum(method)}`, metric: "vo2_max", value: parsed.data.vo2Max.vo2Max,
        unit: "ml/kg/min", physiologicalContext: "unknown" });
      observation.providerMetadata = { measurementMethod: method };
      candidates = [observation];
      break;
    }
    case "core-body-temperature": {
      const parsed = z.object({ coreBodyTemperature: z.object({ sampleTime: SampleTimeSchema, temperatureCelsius: z.number().finite(),
        measurementLocation: z.string().max(80).optional(), id: z.string().max(256).optional() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_core_body_temperature");
      const v = parsed.data.coreBodyTemperature, location = v.measurementLocation ?? "MEASUREMENT_LOCATION_UNSPECIFIED";
      const observation = sampleObservation(common, v.sampleTime, { providerField: "coreBodyTemperature.temperatureCelsius",
        measurementProtocol: `google_core_body_temperature_${safeEnum(location)}`, metric: "core_body_temperature", value: v.temperatureCelsius,
        unit: "celsius", physiologicalContext: "unknown" });
      observation.providerMetadata = { measurementLocation: location };
      if (v.id) observation.externalId = `google-core-temperature:${await sha256(`${common.sourceOriginId}\u0000${v.id}`)}`;
      candidates = [observation];
      break;
    }
    case "active-energy-burned": {
      const parsed = z.object({ activeEnergyBurned: z.object({ interval: IntervalSchema, kcal: z.number().finite().nonnegative() }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_active_energy_burned");
      candidates = [intervalObservation(common, parsed.data.activeEnergyBurned.interval, {
        providerField: "activeEnergyBurned.kcal", measurementProtocol: "google_raw_active_energy_interval",
        metric: "active_energy", statistic: "sum", value: parsed.data.activeEnergyBurned.kcal, unit: "kcal", physiologicalContext: "mixed",
      })];
      break;
    }
    case "active-minutes": {
      const level = z.object({ activityLevel: z.string().min(1).max(80), activeMinutes: Int64Schema }).passthrough();
      const parsed = z.object({ activeMinutes: z.object({ interval: IntervalSchema, activeMinutesByActivityLevel: z.array(level).min(1).max(4) }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_active_minutes");
      const seen = new Set<string>();
      for (const item of parsed.data.activeMinutes.activeMinutesByActivityLevel) {
        if (item.activityLevel.endsWith("UNSPECIFIED")) throw new GoogleHealthMappingError("unspecified_active_minutes_activity_level");
        if (seen.has(item.activityLevel)) throw new GoogleHealthMappingError("duplicate_active_minutes_activity_level");
        seen.add(item.activityLevel);
        const observation = intervalObservation(common, parsed.data.activeMinutes.interval, {
          providerField: `activeMinutes.activeMinutesByActivityLevel.${item.activityLevel.toLowerCase()}`,
          measurementProtocol: `google_active_minutes_${item.activityLevel.toLowerCase()}`,
          metric: "active_minutes", statistic: "sum", value: item.activeMinutes, unit: "min", physiologicalContext: "mixed",
        });
        observation.providerMetadata = { activityLevel: item.activityLevel };
        candidates.push(observation);
      }
      break;
    }
    case "sedentary-period": {
      const parsed = z.object({ sedentaryPeriod: z.object({ interval: IntervalSchema }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_sedentary_period");
      const interval = parsed.data.sedentaryPeriod.interval;
      candidates = [intervalObservation(common, interval, {
        providerField: "sedentaryPeriod.interval", measurementProtocol: "google_worn_sedentary_interval",
        metric: "sedentary_minutes", statistic: "duration", value: positiveDurationSeconds(timestamp(interval.startTime), timestamp(interval.endTime)) / 60,
        unit: "min", physiologicalContext: "awake",
      })];
      break;
    }
    case "exercise": {
      const metrics = z.object({
        caloriesKcal: z.number().finite().nonnegative().optional(), distanceMillimeters: z.number().finite().nonnegative().optional(),
        steps: Int64Schema.optional(), averageHeartRateBeatsPerMinute: Int64Schema.optional(), activeZoneMinutes: Int64Schema.optional(),
      }).passthrough();
      const parsed = z.object({ exercise: z.object({
        interval: IntervalSchema, exerciseType: z.string().min(1).max(120), displayName: z.string().max(240),
        activeDuration: z.string().optional(), metricsSummary: metrics,
        exerciseMetadata: z.object({ hasGps: z.boolean().optional(), poolLengthMillimeters: Int64Schema.optional() }).passthrough().optional(),
        updateTime: z.string().optional(), createTime: z.string().optional(),
      }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_exercise");
      const exercise = parsed.data.exercise;
      const elapsedMinutes = positiveDurationSeconds(timestamp(exercise.interval.startTime), timestamp(exercise.interval.endTime)) / 60;
      const activeSeconds = exercise.activeDuration === undefined ? null : protobufDurationSeconds(exercise.activeDuration);
      if (activeSeconds !== null && activeSeconds > elapsedMinutes * 60) throw new GoogleHealthMappingError("exercise_active_duration_exceeds_elapsed");
      const observation = intervalObservation(common, exercise.interval, {
        providerField: "exercise.interval.elapsedDuration", measurementProtocol: "google_exercise_session_elapsed_duration",
        metric: "workout_duration", statistic: "duration", value: elapsedMinutes, unit: "min", physiologicalContext: "workout",
      });
      // Summary steps/calories remain metadata: canonical totals come from the
      // reconciled interval collections, preventing workout double counting.
      observation.providerMetadata = {
        exerciseType: exercise.exerciseType, displayName: exercise.displayName,
        activeDurationSeconds: activeSeconds, elapsedDurationSeconds: elapsedMinutes * 60,
        summaryCaloriesKcal: exercise.metricsSummary.caloriesKcal ?? null,
        summaryDistanceMillimeters: exercise.metricsSummary.distanceMillimeters ?? null,
        summarySteps: exercise.metricsSummary.steps ?? null,
        averageHeartRateBpm: exercise.metricsSummary.averageHeartRateBeatsPerMinute ?? null,
        activeZoneMinutes: exercise.metricsSummary.activeZoneMinutes ?? null,
        hasGps: exercise.exerciseMetadata?.hasGps ?? null,
        poolLengthMillimeters: exercise.exerciseMetadata?.poolLengthMillimeters ?? null,
        providerUpdateTime: exercise.updateTime ?? null, providerCreateTime: exercise.createTime ?? null,
      };
      candidates = [observation];
      break;
    }
    case "distance": case "altitude": {
      const key = dataType === "distance" ? "distance" : "altitude";
      const parsed = z.object({ [key]: z.object({ interval: IntervalSchema,
        ...(dataType === "distance" ? { millimeters: Int64Schema } : { gainMillimeters: Int64Schema }),
      }).passthrough() }).passthrough().safeParse(raw) as any;
      if (!parsed.success) throw new GoogleHealthMappingError(`invalid_${key}`);
      const value = parsed.data[key], millimeters = dataType === "distance" ? value.millimeters : value.gainMillimeters;
      if (millimeters < 0) throw new GoogleHealthMappingError(`invalid_${key}_semantics`);
      candidates = [intervalObservation(common, value.interval, { providerField: dataType === "distance" ? "distance.millimeters" : "altitude.gainMillimeters",
        measurementProtocol: `google_raw_${key}_interval`, metric: dataType === "distance" ? "distance" : "altitude_gain",
        statistic: "sum", value: millimeters / 1000, unit: "m", physiologicalContext: "mixed" })];
      break;
    }
    case "active-zone-minutes": {
      const parsed = z.object({ activeZoneMinutes: z.object({ interval: IntervalSchema, heartRateZone: z.string().min(1).max(80), activeZoneMinutes: Int64Schema }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success || parsed.data.activeZoneMinutes.activeZoneMinutes < 0) throw new GoogleHealthMappingError("invalid_active_zone_minutes");
      const v = parsed.data.activeZoneMinutes, observation = intervalObservation(common, v.interval, { providerField: "activeZoneMinutes.activeZoneMinutes",
        measurementProtocol: `google_active_zone_minutes_${safeEnum(v.heartRateZone)}`, metric: "active_zone_minutes", statistic: "sum",
        value: v.activeZoneMinutes, unit: "min", physiologicalContext: "workout" });
      if (v.heartRateZone === "HEART_RATE_ZONE_UNSPECIFIED") throw new GoogleHealthMappingError("unspecified_active_zone_minutes_zone");
      observation.providerMetadata = { heartRateZone: v.heartRateZone }; candidates = [observation]; break;
    }
    case "time-in-heart-rate-zone": {
      const parsed = z.object({ timeInHeartRateZone: z.object({ interval: IntervalSchema, heartRateZoneType: z.string().min(1).max(80) }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_time_in_heart_rate_zone");
      const v = parsed.data.timeInHeartRateZone, minutes = positiveDurationSeconds(timestamp(v.interval.startTime), timestamp(v.interval.endTime)) / 60;
      if (v.heartRateZoneType.endsWith("UNSPECIFIED")) throw new GoogleHealthMappingError("unspecified_time_in_heart_rate_zone");
      const observation = intervalObservation(common, v.interval, { providerField: "timeInHeartRateZone.interval",
        measurementProtocol: `google_time_in_hr_zone_${safeEnum(v.heartRateZoneType)}`, metric: "time_in_heart_rate_zone", statistic: "duration",
        value: minutes, unit: "min", physiologicalContext: "workout" });
      observation.providerMetadata = { heartRateZoneType: v.heartRateZoneType }; candidates = [observation]; break;
    }
    case "activity-level": {
      const parsed = z.object({ activityLevel: z.object({ interval: IntervalSchema, activityLevelType: z.string().min(1).max(80) }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success) throw new GoogleHealthMappingError("invalid_activity_level");
      const v = parsed.data.activityLevel, minutes = positiveDurationSeconds(timestamp(v.interval.startTime), timestamp(v.interval.endTime)) / 60;
      if (v.activityLevelType === "ACTIVITY_LEVEL_TYPE_UNSPECIFIED") throw new GoogleHealthMappingError("unspecified_activity_level");
      const observation = intervalObservation(common, v.interval, { providerField: "activityLevel.interval",
        measurementProtocol: `google_activity_level_${safeEnum(v.activityLevelType)}`, metric: "activity_level_duration",
        statistic: "duration", value: minutes, unit: "min", physiologicalContext: "awake" });
      observation.providerMetadata = { activityLevelType: v.activityLevelType }; candidates = [observation]; break;
    }
    case "swim-lengths-data": {
      const parsed = z.object({ swimLengthsData: z.object({ interval: IntervalSchema, swimStrokeType: z.string().min(1).max(80), strokeCount: Int64Schema }).passthrough() }).passthrough().safeParse(raw);
      if (!parsed.success || parsed.data.swimLengthsData.strokeCount < 0) throw new GoogleHealthMappingError("invalid_swim_lengths_data");
      const v = parsed.data.swimLengthsData, observation = intervalObservation(common, v.interval, { providerField: "swimLengthsData.strokeCount",
        measurementProtocol: `google_swim_strokes_${safeEnum(v.swimStrokeType)}`, metric: "swim_strokes", statistic: "sum",
        value: v.strokeCount, unit: "count", physiologicalContext: "workout" });
      observation.providerMetadata = { swimStrokeType: v.swimStrokeType }; candidates = [observation]; break;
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
    providerMetadata: {} as HealthObservationInput["providerMetadata"],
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

function protobufDurationSeconds(value: string): number {
  const match = /^(\d+)(?:\.(\d{1,9}))?s$/.exec(value);
  if (!match) throw new GoogleHealthMappingError("invalid_protobuf_duration");
  const seconds = Number(match[1]) + Number(`0.${match[2] ?? "0"}`);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 7 * 24 * 60 * 60) throw new GoogleHealthMappingError("invalid_protobuf_duration");
  return seconds;
}

async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function truncate(value: string, maximum: number): string {
  return value.slice(0, maximum);
}

function safeEnum(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return normalized.slice(0, 80) || "unspecified";
}
