import { describe, expect, it } from "vitest";
import { mapGoogleHealthCivilDataPoint, mapGoogleHealthDataPoint } from "../src/health/google-health-mapper";
import { buildGoogleHealthListUrl, GOOGLE_HEALTH_SYNC_DATA_TYPES } from "../src/health/google-health-api";

const source = {
  recordingMethod: "PASSIVELY_MEASURED",
  device: { formFactor: "FITNESS_BAND", manufacturer: "Google", displayName: "Fitbit tracker" },
  application: { packageName: "com.google.android.apps.fitness" },
  platform: "FITBIT",
};

describe("Google Health v4 raw mapping", () => {
  it("uses the official lower-camel JSON filter path for every sync type", () => {
    const fields: Record<(typeof GOOGLE_HEALTH_SYNC_DATA_TYPES)[number], string> = {
      steps: "steps.interval.startTime", "heart-rate": "heartRate.sampleTime.physicalTime",
      weight: "weight.sampleTime.physicalTime", "body-fat": "bodyFat.sampleTime.physicalTime",
      sleep: "sleep.interval.civilEndTime", "daily-resting-heart-rate": "dailyRestingHeartRate.date",
      "daily-heart-rate-variability": "dailyHeartRateVariability.date", "heart-rate-variability": "heartRateVariability.sampleTime.physicalTime",
      "oxygen-saturation": "oxygenSaturation.sampleTime.physicalTime", "daily-oxygen-saturation": "dailyOxygenSaturation.date",
      "respiratory-rate-sleep-summary": "respiratoryRateSleepSummary.sampleTime.physicalTime",
      "daily-respiratory-rate": "dailyRespiratoryRate.date", "daily-sleep-temperature-derivations": "dailySleepTemperatureDerivations.date",
      "run-vo2-max": "runVo2Max.sampleTime.physicalTime", "vo2-max": "vo2Max.sampleTime.physicalTime",
      "daily-vo2-max": "dailyVo2Max.date", "core-body-temperature": "coreBodyTemperature.sampleTime.physicalTime",
      "active-energy-burned": "activeEnergyBurned.interval.startTime", "active-minutes": "activeMinutes.interval.startTime",
      "sedentary-period": "sedentaryPeriod.interval.startTime", exercise: "exercise.interval.civilStartTime",
      distance: "distance.interval.startTime", altitude: "altitude.interval.startTime",
      "active-zone-minutes": "activeZoneMinutes.interval.startTime", "time-in-heart-rate-zone": "timeInHeartRateZone.interval.startTime",
      "activity-level": "activityLevel.interval.startTime", "swim-lengths-data": "swimLengthsData.interval.startTime",
    };
    const start = Date.parse("2026-07-01T00:00:00Z"), end = Date.parse("2026-07-02T00:00:00Z");
    for (const dataType of GOOGLE_HEALTH_SYNC_DATA_TYPES) {
      const filter = new URL(buildGoogleHealthListUrl({ dataType, windowStartAt: start, windowEndAt: end, pageToken: null })).searchParams.get("filter");
      const session = dataType === "sleep" || dataType === "exercise";
      const expectedStart = session ? "2026-06-30T12:00:00" : dataType.startsWith("daily-") ? "2026-07-01" : "2026-07-01T00:00:00.000Z";
      const expectedEnd = session ? "2026-07-02T14:00:00" : dataType.startsWith("daily-") ? "2026-07-02" : "2026-07-02T00:00:00.000Z";
      expect(filter, dataType).toBe(`${fields[dataType]} >= "${expectedStart}" AND ${fields[dataType]} < "${expectedEnd}"`);
    }
  });
  it("uses Google's civil sleep/date filters without serializing a physical Z instant", () => {
    const sleep = new URL(buildGoogleHealthListUrl({ dataType: "sleep", windowStartAt: Date.parse("2026-07-01T00:00:00Z"),
      windowEndAt: Date.parse("2026-07-02T00:00:00Z"), pageToken: null }));
    expect(sleep.searchParams.get("filter")).toBe('sleep.interval.civilEndTime >= "2026-06-30T12:00:00" AND sleep.interval.civilEndTime < "2026-07-02T14:00:00"');
    const daily = new URL(buildGoogleHealthListUrl({ dataType: "daily-resting-heart-rate", windowStartAt: Date.parse("2026-07-01T00:00:00Z"),
      windowEndAt: Date.parse("2026-07-02T00:00:00Z"), pageToken: null }));
    expect(daily.searchParams.get("filter")).toBe('dailyRestingHeartRate.date >= "2026-07-01" AND dailyRestingHeartRate.date < "2026-07-02"');
    const partialDay = new URL(buildGoogleHealthListUrl({ dataType: "daily-oxygen-saturation", windowStartAt: Date.parse("2026-07-01T00:00:00Z"),
      windowEndAt: Date.parse("2026-07-02T12:00:00Z"), pageToken: null }));
    expect(partialDay.searchParams.get("filter")).toContain('dailyOxygenSaturation.date < "2026-07-03"');
  });

  it("widens sleep civil bounds across UTC-12, UTC+14 and DST boundaries", () => {
    const url = new URL(buildGoogleHealthListUrl({ dataType: "sleep",
      windowStartAt: Date.parse("2026-03-29T00:30:00Z"), windowEndAt: Date.parse("2026-03-30T00:30:00Z"), pageToken: null }));
    expect(url.searchParams.get("filter")).toBe(
      'sleep.interval.civilEndTime >= "2026-03-28T12:30:00" AND sleep.interval.civilEndTime < "2026-03-30T14:30:00"'
    );
  });
  it("clamps exercise and sleep pages to the official session maximum of 25", () => {
    for (const dataType of ["exercise", "sleep"] as const) {
      const url = new URL(buildGoogleHealthListUrl({ dataType, windowStartAt: Date.parse("2026-07-01T00:00:00Z"),
        windowEndAt: Date.parse("2026-07-02T00:00:00Z"), pageToken: null, pageSize: 10_000 }));
      expect(url.searchParams.get("pageSize")).toBe("25");
    }
  });
  it("preserves Fitbit provenance and accepts an explicit true-zero step interval", async () => {
    const [observation] = await mapGoogleHealthDataPoint("steps", {
      dataSource: source,
      steps: {
        interval: {
          startTime: "2026-07-09T08:00:00Z", startUtcOffset: "7200s",
          endTime: "2026-07-09T08:01:00Z", endUtcOffset: "7200s",
        },
        count: "0",
      },
    }, Date.parse("2026-07-10T00:00:00Z"));
    expect(observation).toMatchObject({
      sourceFamily: "google_wearables", sourceApp: "com.google.android.apps.fitness",
      deviceModel: "Fitbit tracker", recordingMethod: "passive",
      providerField: "steps.count", metric: "steps", value: 0, unit: "count",
      localOffsetStartMinutes: 120, civilDate: "2026-07-09",
    });
    expect(observation.externalId).toMatch(/^google-health:steps:[a-f0-9]{64}$/);
  });

  it("maps sample types without fabricating a measurement interval", async () => {
    const [observation] = await mapGoogleHealthDataPoint("heart-rate", {
      name: "users/health-user/dataTypes/heart-rate/dataPoints/abcd",
      dataSource: source,
      heartRate: {
        sampleTime: { physicalTime: "2026-07-09T08:00:00Z", utcOffset: "7200s" },
        metadata: { motionContext: "SEDENTARY", sensorLocation: "WRIST" },
        beatsPerMinute: "52",
      },
    }, Date.parse("2026-07-10T00:00:00Z"));
    expect(observation).toMatchObject({
      externalId: "users/health-user/dataTypes/heart-rate/dataPoints/abcd",
      granularity: "sample", physicalStartAt: Date.parse("2026-07-09T08:00:00Z"),
      physicalEndAt: Date.parse("2026-07-09T08:00:00Z"),
      measurementWindowSeconds: null, physiologicalContext: "rest", value: 52,
    });
  });

  it("fails closed when a protobuf UTC offset cannot be represented in whole minutes", async () => {
    await expect(mapGoogleHealthDataPoint("body-fat", {
      dataSource: source,
      bodyFat: {
        sampleTime: { physicalTime: "2026-07-09T08:00:00Z", utcOffset: "61.5s" },
        percentage: 18.5,
      },
    }, Date.parse("2026-07-10T00:00:00Z"))).rejects.toMatchObject({ code: "unsupported_utc_offset_precision" });
  });

  it("maps the documented weightGrams and body-fat percentage fields without unit ambiguity", async () => {
    const sampleTime = { physicalTime: "2026-07-09T08:00:00Z", utcOffset: "7200s" };
    const [weight] = await mapGoogleHealthDataPoint("weight", {
      dataSource: source, weight: { sampleTime, weightGrams: 72_350 },
    }, Date.parse("2026-07-10T00:00:00Z"));
    const [bodyFat] = await mapGoogleHealthDataPoint("body-fat", {
      dataSource: source, bodyFat: { sampleTime, percentage: 18.5 },
    }, Date.parse("2026-07-10T00:00:00Z"));
    expect(weight).toMatchObject({ providerField: "weight.weightGrams", value: 72.35, unit: "kg" });
    expect(bodyFat).toMatchObject({ providerField: "bodyFat.percentage", value: 18.5, unit: "percent" });
  });

  it("maps documented sleep stages as source-attributed physical intervals", async () => {
    const observations = await mapGoogleHealthDataPoint("sleep", {
      name: "users/u/dataTypes/sleep/dataPoints/night-1",
      dataSource: source,
      sleep: {
        interval: {
          startTime: "2026-10-24T22:00:00Z", startUtcOffset: "7200s",
          endTime: "2026-10-25T06:00:00Z", endUtcOffset: "3600s",
        },
        type: "STAGES",
        stages: [
          { startTime: "2026-10-24T22:00:00Z", startUtcOffset: "7200s", endTime: "2026-10-24T22:30:00Z", endUtcOffset: "7200s", type: "LIGHT" },
          { startTime: "2026-10-24T22:30:00Z", startUtcOffset: "7200s", endTime: "2026-10-24T23:00:00Z", endUtcOffset: "7200s", type: "DEEP" },
          { startTime: "2026-10-24T23:00:00Z", startUtcOffset: "7200s", endTime: "2026-10-24T23:15:00Z", endUtcOffset: "7200s", type: "AWAKE" },
        ],
        metadata: { externalId: "fitbit-sleep-1", processed: true },
      },
    }, Date.parse("2026-10-25T12:00:00Z"));
    expect(observations).toHaveLength(3);
    expect(observations.map(({ metric, value }) => ({ metric, value }))).toEqual([
      { metric: "sleep_core", value: 30 }, { metric: "sleep_deep", value: 30 }, { metric: "sleep_awake", value: 15 },
    ]);
    expect(observations[0]).toMatchObject({
      deviceModel: "Fitbit tracker",
      civilDate: "2026-10-25", localOffsetStartMinutes: 120,
      measurementProtocol: "google_raw_sleep_stage_segment",
    });
    expect(observations[0].externalId).toMatch(/^google-sleep-stage:[a-f0-9]{64}$/);
  });

  it("keeps official sleep summaries for no-stage naps and exposes stages status without inventing stages", async () => {
    const observations = await mapGoogleHealthDataPoint("sleep", {
      name: "users/u/dataTypes/sleep/dataPoints/nap-1", dataSource: source,
      sleep: {
        interval: { startTime: "2026-07-09T12:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-09T13:15:00Z", endUtcOffset: "7200s" },
        type: "CLASSIC", stages: [],
        metadata: { nap: true, stagesStatus: "REJECTED_NAP", processed: true },
        summary: { minutesInSleepPeriod: "75", minutesAsleep: "68", minutesAwake: "7" },
      },
    }, Date.parse("2026-07-10T00:00:00Z"));
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      metric: "sleep_core", value: 68, providerField: "sleep.summary.minutesAsleep",
      measurementProtocol: "google_sleep_nap_summary",
      providerAlgorithmVersion: "stages_status:rejected_nap",
    });
  });

  it("derives collision-resistant identities for unnamed sleep sessions", async () => {
    const make = (start: string) => mapGoogleHealthDataPoint("sleep", { dataSource: source, sleep: {
      interval: { startTime: start, startUtcOffset: "0s", endTime: new Date(Date.parse(start) + 3_600_000).toISOString(), endUtcOffset: "0s" },
      stages: [{ startTime: start, startUtcOffset: "0s", endTime: new Date(Date.parse(start) + 1_800_000).toISOString(), endUtcOffset: "0s", type: "LIGHT" }],
    } }, Date.parse("2026-07-10T00:00:00Z"));
    const [first] = await make("2026-07-08T22:00:00Z");
    const [second] = await make("2026-07-09T22:00:00Z");
    expect(first.externalId).toMatch(/^google-health:sleep:[a-f0-9]{64}$/);
    expect(second.externalId).not.toBe(first.externalId);
  });

  it("keeps official daily HRV as civil-only protocol-distinct facts", async () => {
    const facts = await mapGoogleHealthCivilDataPoint("daily-heart-rate-variability", {
      name: "users/u/dataTypes/daily-heart-rate-variability/dataPoints/2026-07-09",
      dataSource: source,
      dailyHeartRateVariability: {
        date: { year: 2026, month: 7, day: 9 },
        averageHeartRateVariabilityMilliseconds: 41.5,
        deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds: 52.25,
      },
    }, Date.parse("2026-07-10T00:00:00Z"));
    expect(facts).toHaveLength(2);
    expect(facts.map((f) => [f.measurementProtocol, f.physiologicalContext, f.value])).toEqual([
      ["google_daily_rmssd", "daily", 41.5], ["google_daily_deep_sleep_rmssd", "deep_sleep", 52.25],
    ]);
    expect(facts.every((f) => f.civilDate === "2026-07-09" && f.deviceModel === "Fitbit tracker")).toBe(true);
    expect(facts[0]).not.toHaveProperty("physicalStartAt");
  });

  it("preserves the documented daily RHR calculation protocol", async () => {
    const [fact] = await mapGoogleHealthCivilDataPoint("daily-resting-heart-rate", {
      dataSource: source,
      dailyRestingHeartRate: { date: { year: 2026, month: 7, day: 9 }, beatsPerMinute: "51",
        dailyRestingHeartRateMetadata: { calculationMethod: "WITH_SLEEP" } },
    }, Date.parse("2026-07-10T00:00:00Z"));
    expect(fact).toMatchObject({ metric: "resting_heart_rate", value: 51, civilDate: "2026-07-09",
      measurementProtocol: "google_daily_rhr_with_sleep", physiologicalContext: "sleep" });
  });

  it("keeps intraday RMSSD and SDNN as distinct canonical series", async () => {
    const facts = await mapGoogleHealthDataPoint("heart-rate-variability", { dataSource: source, heartRateVariability: {
      sampleTime: { physicalTime: "2026-07-09T03:00:00Z", utcOffset: "7200s" },
      rootMeanSquareOfSuccessiveDifferencesMilliseconds: 43.2, standardDeviationMilliseconds: 51.1,
    } }, Date.parse("2026-07-10T00:00:00Z"));
    expect(facts.map(({ metric, measurementProtocol }) => [metric, measurementProtocol])).toEqual([
      ["hrv_rmssd", "google_intraday_rmssd"], ["hrv_sdnn", "google_intraday_sdnn"],
    ]);
  });

  it("maps SpO2 and preserves daily confidence bounds as metadata, not extrema", async () => {
    const [sample] = await mapGoogleHealthDataPoint("oxygen-saturation", { dataSource: source, oxygenSaturation: {
      sampleTime: { physicalTime: "2026-07-09T03:00:00Z", utcOffset: "7200s" }, percentage: 97.1,
    } }, Date.parse("2026-07-10T00:00:00Z"));
    const [daily] = await mapGoogleHealthCivilDataPoint("daily-oxygen-saturation", { dataSource: source, dailyOxygenSaturation: {
      date: { year: 2026, month: 7, day: 9 }, averagePercentage: 96, lowerBoundPercentage: 94, upperBoundPercentage: 98,
    } }, Date.parse("2026-07-10T00:00:00Z"));
    expect(sample).toMatchObject({ metric: "spo2", statistic: "sample", measurementProtocol: "google_instantaneous_spo2" });
    expect(daily).toMatchObject({ metric: "spo2", statistic: "average", measurementProtocol: "google_daily_sleep_spo2_average",
      providerMetadata: { lowerConfidenceBoundPercentage: 94, upperConfidenceBoundPercentage: 98 } });
  });

  it("rejects contradictory physiological metadata while optional metadata may be absent", async () => {
    const synced = Date.parse("2026-07-10T00:00:00Z"), date = { year: 2026, month: 7, day: 9 };
    await expect(mapGoogleHealthCivilDataPoint("daily-oxygen-saturation", { dataSource: source, dailyOxygenSaturation: {
      date, averagePercentage: 96, lowerBoundPercentage: 98, upperBoundPercentage: 99,
    } }, synced)).rejects.toMatchObject({ code: "invalid_daily_oxygen_saturation_semantics" });
    await expect(mapGoogleHealthCivilDataPoint("daily-oxygen-saturation", { dataSource: source, dailyOxygenSaturation: {
      date, averagePercentage: 96, lowerBoundPercentage: 94, upperBoundPercentage: 98, standardDeviationPercentage: -0.1,
    } }, synced)).rejects.toMatchObject({ code: "invalid_daily_oxygen_saturation_semantics" });
    const [valid] = await mapGoogleHealthDataPoint("respiratory-rate-sleep-summary", { dataSource: source, respiratoryRateSleepSummary: {
      sampleTime: { physicalTime: "2026-07-09T06:00:00Z", utcOffset: "7200s" }, fullSleepStats: { breathsPerMinute: 15 },
    } }, synced);
    expect(valid.providerMetadata).toEqual({ standardDeviation: null, signalToNoise: null });
    await expect(mapGoogleHealthDataPoint("respiratory-rate-sleep-summary", { dataSource: source, respiratoryRateSleepSummary: {
      sampleTime: { physicalTime: "2026-07-09T06:00:00Z", utcOffset: "7200s" }, fullSleepStats: { breathsPerMinute: 15, signalToNoise: -1 },
    } }, synced)).rejects.toMatchObject({ code: "invalid_respiratory_rate_sleep_summary" });
    await expect(mapGoogleHealthCivilDataPoint("daily-vo2-max", { dataSource: source, dailyVo2Max: {
      date, vo2Max: 46, vo2MaxCovariance: -1,
    } }, synced)).rejects.toMatchObject({ code: "invalid_daily_vo2_max_semantics" });
  });

  it("preserves sleep-stage respiratory protocols and signal quality metadata", async () => {
    const facts = await mapGoogleHealthDataPoint("respiratory-rate-sleep-summary", { dataSource: source, respiratoryRateSleepSummary: {
      sampleTime: { physicalTime: "2026-07-09T06:00:00Z", utcOffset: "7200s" },
      fullSleepStats: { breathsPerMinute: 15.2, standardDeviation: 1.1, signalToNoise: 8 },
      deepSleepStats: { breathsPerMinute: 14.8 }, remSleepStats: { breathsPerMinute: 16.1 },
    } }, Date.parse("2026-07-10T00:00:00Z"));
    expect(facts.map((v) => v.measurementProtocol)).toEqual([
      "google_sleep_respiratory_rate_full", "google_sleep_respiratory_rate_deep", "google_sleep_respiratory_rate_rem",
    ]);
    expect(facts[0].providerMetadata).toEqual({ standardDeviation: 1.1, signalToNoise: 8 });
  });

  it("emits only a baseline-relative sleep temperature delta", async () => {
    const [fact] = await mapGoogleHealthCivilDataPoint("daily-sleep-temperature-derivations", { dataSource: source,
      dailySleepTemperatureDerivations: { date: { year: 2026, month: 7, day: 9 }, nightlyTemperatureCelsius: 33.4,
        baselineTemperatureCelsius: 33.0, relativeNightlyStddev30dCelsius: 0.2 } }, Date.parse("2026-07-10T00:00:00Z"));
    expect(fact).toMatchObject({ metric: "skin_temperature_delta", unit: "celsius_delta",
      measurementProtocol: "google_nightly_skin_temperature_minus_30d_median_baseline" });
    expect(fact.value).toBeCloseTo(0.4);
    await expect(mapGoogleHealthCivilDataPoint("daily-sleep-temperature-derivations", { dataSource: source,
      dailySleepTemperatureDerivations: { date: { year: 2026, month: 7, day: 9 }, nightlyTemperatureCelsius: 33.4 } },
    Date.parse("2026-07-10T00:00:00Z"))).rejects.toMatchObject({ code: "sleep_temperature_missing_baseline" });
  });

  it("keeps measured, method-tagged and provider-estimated VO2 facts explicit", async () => {
    const time = { physicalTime: "2026-07-09T06:00:00Z", utcOffset: "7200s" };
    const [run] = await mapGoogleHealthDataPoint("run-vo2-max", { dataSource: source, runVo2Max: { sampleTime: time, runVo2Max: 48 } }, Date.parse("2026-07-10T00:00:00Z"));
    const [method] = await mapGoogleHealthDataPoint("vo2-max", { dataSource: source, vo2Max: { sampleTime: time, vo2Max: 47, measurementMethod: "GOOGLE_DEMOGRAPHIC" } }, Date.parse("2026-07-10T00:00:00Z"));
    const [daily] = await mapGoogleHealthCivilDataPoint("daily-vo2-max", { dataSource: source, dailyVo2Max: { date: { year: 2026, month: 7, day: 9 }, vo2Max: 46, estimated: true } }, Date.parse("2026-07-10T00:00:00Z"));
    expect(run.measurementProtocol).toBe("google_run_vo2_max");
    expect(method).toMatchObject({ measurementProtocol: "google_vo2_max_google_demographic", providerMetadata: { measurementMethod: "GOOGLE_DEMOGRAPHIC" } });
    expect(daily).toMatchObject({ measurementProtocol: "google_daily_vo2_max", qualityFlags: ["provider_estimated"], providerMetadata: { providerEstimated: true } });
  });

  it("never aliases absolute core temperature to a wearable delta", async () => {
    const [fact] = await mapGoogleHealthDataPoint("core-body-temperature", { dataSource: source, coreBodyTemperature: {
      sampleTime: { physicalTime: "2026-07-09T06:00:00Z", utcOffset: "7200s" }, temperatureCelsius: 37.1, measurementLocation: "MOUTH",
    } }, Date.parse("2026-07-10T00:00:00Z"));
    expect(fact).toMatchObject({ metric: "core_body_temperature", unit: "celsius", value: 37.1,
      measurementProtocol: "google_core_body_temperature_mouth", providerMetadata: { measurementLocation: "MOUTH" } });
  });

  it("maps canonical activity intervals and retains level provenance", async () => {
    const interval = { startTime: "2026-07-10T08:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-10T09:00:00Z", endUtcOffset: "7200s" };
    const [energy] = await mapGoogleHealthDataPoint("active-energy-burned", { dataSource: source, activeEnergyBurned: { interval, kcal: 123.5 } }, Date.parse("2026-07-10T10:00:00Z"));
    expect(energy).toMatchObject({ metric: "active_energy", value: 123.5, measurementProtocol: "google_raw_active_energy_interval" });
    const minutes = await mapGoogleHealthDataPoint("active-minutes", { dataSource: source, activeMinutes: { interval, activeMinutesByActivityLevel: [
      { activityLevel: "LIGHT", activeMinutes: "20" }, { activityLevel: "VIGOROUS", activeMinutes: "7" },
    ] } }, Date.parse("2026-07-10T10:00:00Z"));
    expect(minutes.map((item) => [item.providerMetadata.activityLevel, item.value])).toEqual([["LIGHT", 20], ["VIGOROUS", 7]]);
    const [sedentary] = await mapGoogleHealthDataPoint("sedentary-period", { dataSource: source, sedentaryPeriod: { interval } }, Date.parse("2026-07-10T10:00:00Z"));
    expect(sedentary).toMatchObject({ metric: "sedentary_minutes", value: 60, statistic: "duration" });
  });

  it("preserves future exercise types and separates active from elapsed time", async () => {
    const interval = { startTime: "2026-07-10T08:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-10T09:00:00Z", endUtcOffset: "7200s" };
    const [exercise] = await mapGoogleHealthDataPoint("exercise", { name: "users/u/dataTypes/exercise/dataPoints/session-1", dataSource: source, exercise: {
      interval, exerciseType: "FUTURE_RACKET_SPORT", displayName: "New sport", activeDuration: "2700s",
      metricsSummary: { caloriesKcal: 420, steps: "3000", distanceMillimeters: 5100000 }, exerciseMetadata: { hasGps: true },
    } }, Date.parse("2026-07-10T10:00:00Z"));
    expect(exercise).toMatchObject({ metric: "workout_duration", value: 60, providerMetadata: {
      exerciseType: "FUTURE_RACKET_SPORT", activeDurationSeconds: 2700, elapsedDurationSeconds: 3600,
      summaryCaloriesKcal: 420, summarySteps: 3000, summaryDistanceMillimeters: 5100000,
    } });
  });

  it("rejects duplicate activity levels and impossible exercise active time", async () => {
    const interval = { startTime: "2026-07-10T08:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-10T09:00:00Z", endUtcOffset: "7200s" };
    await expect(mapGoogleHealthDataPoint("active-minutes", { activeMinutes: { interval, activeMinutesByActivityLevel: [
      { activityLevel: "LIGHT", activeMinutes: "2" }, { activityLevel: "LIGHT", activeMinutes: "3" },
    ] } }, Date.parse("2026-07-10T10:00:00Z"))).rejects.toMatchObject({ code: "duplicate_active_minutes_activity_level" });
    await expect(mapGoogleHealthDataPoint("exercise", { exercise: { interval, exerciseType: "RUNNING", displayName: "Run", activeDuration: "4000s", metricsSummary: {} } }, Date.parse("2026-07-10T10:00:00Z"))).rejects.toMatchObject({ code: "exercise_active_duration_exceeds_elapsed" });
  });

  it("maps Fitbit distance and zone minutes without using exercise summaries", async () => {
    const interval = { startTime: "2026-07-10T08:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-10T08:10:00Z", endUtcOffset: "7200s" };
    const [distance] = await mapGoogleHealthDataPoint("distance", { dataSource: source, distance: { interval, millimeters: "1250" } }, Date.parse("2026-07-10T10:00:00Z"));
    const [zone] = await mapGoogleHealthDataPoint("active-zone-minutes", { dataSource: source, activeZoneMinutes: { interval, heartRateZone: "CARDIO", activeZoneMinutes: "2" } }, Date.parse("2026-07-10T10:00:00Z"));
    const [time] = await mapGoogleHealthDataPoint("time-in-heart-rate-zone", { dataSource: source, timeInHeartRateZone: { interval, heartRateZoneType: "MODERATE" } }, Date.parse("2026-07-10T10:00:00Z"));
    expect(distance).toMatchObject({ metric: "distance", value: 1.25, unit: "m" });
    expect(zone).toMatchObject({ metric: "active_zone_minutes", value: 2, providerMetadata: { heartRateZone: "CARDIO" } });
    expect(time).toMatchObject({ metric: "time_in_heart_rate_zone", value: 10, providerMetadata: { heartRateZoneType: "MODERATE" } });
    const [level] = await mapGoogleHealthDataPoint("activity-level", { dataSource: source, activityLevel: { interval, activityLevelType: "FUTURE_HIGH_INTENSITY" } }, Date.parse("2026-07-10T10:00:00Z"));
    expect(level).toMatchObject({ metric: "activity_level_duration", value: 10, providerMetadata: { activityLevelType: "FUTURE_HIGH_INTENSITY" } });
    expect(new Set([zone.metric, time.metric, level.metric]).size).toBe(3);
  });

  it("rejects unspecified activity classifications rather than assigning semantics", async () => {
    const interval = { startTime: "2026-07-10T08:00:00Z", startUtcOffset: "7200s", endTime: "2026-07-10T08:10:00Z", endUtcOffset: "7200s" };
    await expect(mapGoogleHealthDataPoint("active-zone-minutes", { activeZoneMinutes: { interval, heartRateZone: "HEART_RATE_ZONE_UNSPECIFIED", activeZoneMinutes: "1" } }, 1)).rejects.toMatchObject({ code: "unspecified_active_zone_minutes_zone" });
    await expect(mapGoogleHealthDataPoint("time-in-heart-rate-zone", { timeInHeartRateZone: { interval, heartRateZoneType: "HEART_RATE_ZONE_UNSPECIFIED" } }, 1)).rejects.toMatchObject({ code: "unspecified_time_in_heart_rate_zone" });
    await expect(mapGoogleHealthDataPoint("activity-level", { activityLevel: { interval, activityLevelType: "ACTIVITY_LEVEL_TYPE_UNSPECIFIED" } }, 1)).rejects.toMatchObject({ code: "unspecified_activity_level" });
    await expect(mapGoogleHealthDataPoint("active-minutes", { activeMinutes: { interval, activeMinutesByActivityLevel: [{ activityLevel: "ACTIVITY_LEVEL_UNSPECIFIED", activeMinutes: "1" }] } }, 1)).rejects.toMatchObject({ code: "unspecified_active_minutes_activity_level" });
  });
});
