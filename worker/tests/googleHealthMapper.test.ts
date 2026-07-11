import { describe, expect, it } from "vitest";
import { mapGoogleHealthCivilDataPoint, mapGoogleHealthDataPoint } from "../src/health/google-health-mapper";
import { buildGoogleHealthListUrl } from "../src/health/google-health-api";

const source = {
  recordingMethod: "PASSIVELY_MEASURED",
  device: { formFactor: "FITNESS_BAND", manufacturer: "Google", displayName: "Fitbit tracker" },
  application: { packageName: "com.google.android.apps.fitness" },
  platform: "FITBIT",
};

describe("Google Health v4 raw mapping", () => {
  it("uses Google's civil sleep/date filters without serializing a physical Z instant", () => {
    const sleep = new URL(buildGoogleHealthListUrl({ dataType: "sleep", windowStartAt: Date.parse("2026-07-01T00:00:00Z"),
      windowEndAt: Date.parse("2026-07-02T00:00:00Z"), pageToken: null }));
    expect(sleep.searchParams.get("filter")).toBe('sleep.interval.civil_end_time >= "2026-06-30T12:00:00" AND sleep.interval.civil_end_time < "2026-07-02T14:00:00"');
    const daily = new URL(buildGoogleHealthListUrl({ dataType: "daily-resting-heart-rate", windowStartAt: Date.parse("2026-07-01T00:00:00Z"),
      windowEndAt: Date.parse("2026-07-02T00:00:00Z"), pageToken: null }));
    expect(daily.searchParams.get("filter")).toBe('daily_resting_heart_rate.date >= "2026-07-01" AND daily_resting_heart_rate.date < "2026-07-02"');
  });

  it("widens sleep civil bounds across UTC-12, UTC+14 and DST boundaries", () => {
    const url = new URL(buildGoogleHealthListUrl({ dataType: "sleep",
      windowStartAt: Date.parse("2026-03-29T00:30:00Z"), windowEndAt: Date.parse("2026-03-30T00:30:00Z"), pageToken: null }));
    expect(url.searchParams.get("filter")).toBe(
      'sleep.interval.civil_end_time >= "2026-03-28T12:30:00" AND sleep.interval.civil_end_time < "2026-03-30T14:30:00"'
    );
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
});
