import { describe, expect, it } from "vitest";
import { mapGoogleHealthDataPoint } from "../src/health/google-health-mapper";

const source = {
  recordingMethod: "PASSIVELY_MEASURED",
  device: { formFactor: "FITNESS_BAND", manufacturer: "Google", displayName: "Fitbit tracker" },
  application: { packageName: "com.google.android.apps.fitness" },
  platform: "FITBIT",
};

describe("Google Health v4 raw mapping", () => {
  it("preserves Fitbit provenance and accepts an explicit true-zero step interval", async () => {
    const observation = await mapGoogleHealthDataPoint("steps", {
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
    const observation = await mapGoogleHealthDataPoint("heart-rate", {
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
    const weight = await mapGoogleHealthDataPoint("weight", {
      dataSource: source, weight: { sampleTime, weightGrams: 72_350 },
    }, Date.parse("2026-07-10T00:00:00Z"));
    const bodyFat = await mapGoogleHealthDataPoint("body-fat", {
      dataSource: source, bodyFat: { sampleTime, percentage: 18.5 },
    }, Date.parse("2026-07-10T00:00:00Z"));
    expect(weight).toMatchObject({ providerField: "weight.weightGrams", value: 72.35, unit: "kg" });
    expect(bodyFat).toMatchObject({ providerField: "bodyFat.percentage", value: 18.5, unit: "percent" });
  });
});
