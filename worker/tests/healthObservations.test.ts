import { describe, expect, it } from "vitest";
import {
  civilDateAt,
  observationDigest,
  reconcileDailyAggregates,
  validateHealthObservation,
} from "../src/health/observations";

const base = {
  provider: "apple_health",
  sourceFamily: "apple_health",
  sourceOriginId: "com.apple.Health",
  sourceApp: "Bite iOS",
  deviceModel: "iPhone",
  recordingMethod: "passive",
  providerField: "HKQuantityTypeIdentifierStepCount",
  measurementProtocol: "provider_daily_total",
  measurementWindowSeconds: null,
  physiologicalContext: "daily",
  providerAlgorithmVersion: null,
  externalId: "steps-1",
  revision: 0,
  metric: "steps",
  statistic: "sum",
  value: 0,
  unit: "count",
  granularity: "daily_aggregate",
  physicalStartAt: Date.parse("2026-03-28T23:00:00Z"),
  physicalEndAt: Date.parse("2026-03-29T22:00:00Z"),
  timeZoneStartId: "Europe/Rome",
  timeZoneEndId: "Europe/Rome",
  localOffsetStartMinutes: 60,
  localOffsetEndMinutes: 120,
  civilDate: "2026-03-29",
  capturedAt: Date.parse("2026-03-29T22:00:01Z"),
  syncedAt: null,
  sampleCount: 1,
  expectedSampleCount: 1,
  missingReason: null,
  deleted: false,
  qualityFlags: ["timezone_transition"],
} as const;

describe("source-aware health observation contract", () => {
  it("preserves a true zero and a 23-hour DST civil day", () => {
    const parsed = validateHealthObservation(base, Date.parse("2026-04-01T00:00:00Z"));
    expect(parsed.success).toBe(true);
    expect(base.physicalEndAt - base.physicalStartAt).toBe(23 * 60 * 60 * 1000);
    expect(civilDateAt(base.physicalStartAt, base.localOffsetStartMinutes)).toBe("2026-03-29");
  });

  it("preserves a 25-hour fall DST day without changing its civil date", () => {
    const start = Date.parse("2026-10-24T22:00:00Z");
    const end = Date.parse("2026-10-25T23:00:00Z");
    const parsed = validateHealthObservation({
      ...base,
      externalId: "steps-fall",
      physicalStartAt: start,
      physicalEndAt: end,
      localOffsetStartMinutes: 120,
      localOffsetEndMinutes: 60,
      civilDate: "2026-10-25",
      capturedAt: end,
    }, Date.parse("2026-10-26T00:00:00Z"));
    expect(parsed.success).toBe(true);
    expect(end - start).toBe(25 * 60 * 60 * 1000);
  });

  it("distinguishes missing from zero and keeps HRV methods separate", () => {
    expect(validateHealthObservation({ ...base, value: null, missingReason: null }).success).toBe(false);
    expect(validateHealthObservation({ ...base, value: 0, missingReason: "off_wrist" }).success).toBe(false);
    expect(validateHealthObservation({
      ...base, externalId: "hrv-1", metric: "hrv_sdnn", unit: "ms", statistic: "average", value: 42,
      providerField: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN", measurementProtocol: "apple_sdnn_window",
      measurementWindowSeconds: 60, physiologicalContext: "rest", granularity: "interval",
    }).success).toBe(true);
    expect(validateHealthObservation({
      ...base, provider: "google_health", sourceFamily: "google_wearables", sourceOriginId: "fitbit-air-device-1",
      externalId: "hrv-2", metric: "hrv_rmssd", unit: "ms", statistic: "average", value: 42,
      providerField: "dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds",
      measurementProtocol: "google_daily_rmssd",
      measurementWindowSeconds: 86_400, physiologicalContext: "daily",
    }).success).toBe(true);
    expect(validateHealthObservation({
      ...base, externalId: "hrv-bad", metric: "hrv_sdnn", unit: "bpm", statistic: "average", value: 42,
      measurementWindowSeconds: 60,
    }).success).toBe(false);
  });

  it("requires a tombstone revision for provider deletions", () => {
    expect(validateHealthObservation({
      ...base, revision: 1, value: null, missingReason: "deleted", deleted: true,
    }).success).toBe(true);
    expect(validateHealthObservation({
      ...base, revision: 1, value: null, missingReason: "deleted", deleted: false,
    }).success).toBe(false);
  });

  it("digests the complete canonical payload", async () => {
    const parsed = validateHealthObservation(base);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const digest = await observationDigest(parsed.data);
    expect(await observationDigest(parsed.data)).toBe(digest);
    const revised = validateHealthObservation({ ...base, revision: 1 });
    expect(revised.success).toBe(true);
    if (!revised.success) return;
    expect(await observationDigest(revised.data)).not.toBe(digest);
  });

  it("never sums overlapping Apple and Google daily totals", () => {
    const apple = validateHealthObservation(base);
    const google = validateHealthObservation({
      ...base,
      provider: "google_health",
      sourceFamily: "google_wearables",
      sourceOriginId: "fitbit-air-device-1",
      sourceApp: "Google Health",
      externalId: "google-steps",
      value: 9_800,
    });
    expect(apple.success && google.success).toBe(true);
    if (!apple.success || !google.success) return;

    const unresolved = reconcileDailyAggregates([apple.data, google.data]);
    expect(unresolved.selected).toHaveLength(0);
    expect(unresolved.unresolved[0]?.reason).toBe("source_preference_required");

    const resolved = reconcileDailyAggregates(
      [apple.data, google.data],
      { steps: "google_health" }
    );
    expect(resolved.unresolved).toHaveLength(0);
    expect(resolved.selected).toHaveLength(1);
    expect(resolved.selected[0].value).toBe(9_800);
  });

  it("applies the highest revision before tombstone filtering", () => {
    const original = validateHealthObservation(base);
    const deleted = validateHealthObservation({
      ...base, revision: 2, value: null, missingReason: "deleted", deleted: true,
    });
    expect(original.success && deleted.success).toBe(true);
    if (!original.success || !deleted.success) return;
    expect(reconcileDailyAggregates([deleted.data, original.data]).selected).toHaveLength(0);
  });

  it("keeps multiple granular observations instead of collapsing a civil day", () => {
    const first = validateHealthObservation({
      ...base, externalId: "hr-1", metric: "heart_rate", statistic: "sample", value: 62,
      unit: "bpm", granularity: "sample", providerField: "heartRate",
      measurementProtocol: "optical_sample", physiologicalContext: "awake",
      physicalEndAt: base.physicalStartAt, localOffsetEndMinutes: 60,
    });
    const second = validateHealthObservation({
      ...base, externalId: "hr-2", metric: "heart_rate", statistic: "sample", value: 70,
      unit: "bpm", granularity: "sample", providerField: "heartRate",
      measurementProtocol: "optical_sample", physiologicalContext: "awake",
      physicalStartAt: base.physicalStartAt + 60_000,
      physicalEndAt: base.physicalStartAt + 60_000, localOffsetEndMinutes: 60,
    });
    expect(first.success && second.success).toBe(true);
    if (!first.success || !second.success) return;
    expect(reconcileDailyAggregates([first.data, second.data]).selected).toHaveLength(2);
  });

  it("rejects impossible end offsets and malformed daily windows", () => {
    expect(validateHealthObservation({ ...base, localOffsetEndMinutes: 60 }).success).toBe(false);
    expect(validateHealthObservation({ ...base, physicalEndAt: base.physicalEndAt - 60_000 }).success).toBe(false);
  });

  it("rejects unsupported HRV provider fields", () => {
    expect(validateHealthObservation({
      ...base, metric: "hrv_rmssd", unit: "ms", value: 44,
      providerField: "inventedRmssd", measurementProtocol: "google_daily_rmssd",
      measurementWindowSeconds: 60,
    }).success).toBe(false);
  });

  it("rejects SDNN/RMSSD and daily/deep-sleep protocol mismatches", () => {
    expect(validateHealthObservation({
      ...base, metric: "hrv_rmssd", unit: "ms", value: 44,
      providerField: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
      measurementProtocol: "apple_sdnn_window", measurementWindowSeconds: 60,
      physiologicalContext: "rest", granularity: "interval",
    }).success).toBe(false);
    expect(validateHealthObservation({
      ...base, metric: "heart_rate", unit: "bpm", value: 60,
      providerField: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
      measurementProtocol: "optical_sample", physiologicalContext: "rest",
      granularity: "interval",
    }).success).toBe(false);
    expect(validateHealthObservation({
      ...base, provider: "google_health", sourceFamily: "google_wearables",
      sourceOriginId: "fitbit-air-device-1", metric: "hrv_rmssd", unit: "ms", value: 44,
      providerField: "dailyHeartRateVariability.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds",
      measurementProtocol: "google_daily_rmssd",
      measurementWindowSeconds: 300, physiologicalContext: "daily", granularity: "daily_aggregate",
    }).success).toBe(false);
  });

  it("fails closed when one provider has multiple source lineages", () => {
    const first = validateHealthObservation({ ...base, value: 1_000 });
    const second = validateHealthObservation({
      ...base, externalId: "steps-watch", sourceOriginId: "com.vendor.watch", value: 900,
    });
    expect(first.success && second.success).toBe(true);
    if (!first.success || !second.success) return;
    const unresolved = reconcileDailyAggregates([first.data, second.data]);
    expect(unresolved.selected).toHaveLength(0);
    expect(unresolved.unresolved[0]?.reason).toBe("source_lineage_preference_required");
    expect(reconcileDailyAggregates(
      [first.data, second.data], {}, { steps: "com.apple.Health" }
    ).selected[0]?.value).toBe(1_000);
  });

  it("accepts authoritative offsets without fabricating a timezone identity", () => {
    expect(validateHealthObservation({
      ...base, timeZoneStartId: null, timeZoneEndId: null,
    }).success).toBe(true);
  });

  it("keeps RMSSD and SDNN facts from the same Google v4 data point", () => {
    const sampleStart = Date.parse("2026-03-29T10:00:00Z");
    const shared = {
      ...base, provider: "google_health" as const, sourceFamily: "google_wearables" as const,
      sourceOriginId: "fitbit-air-device-1", externalId: "users/u/dataTypes/heart-rate-variability/dataPoints/abc",
      granularity: "sample" as const, statistic: "sample" as const,
      physicalStartAt: sampleStart, physicalEndAt: sampleStart,
      localOffsetStartMinutes: 120, localOffsetEndMinutes: 120,
      timeZoneStartId: null, timeZoneEndId: null, measurementWindowSeconds: null,
      civilDate: "2026-03-29", physiologicalContext: "rest" as const,
    };
    const rmssd = validateHealthObservation({
      ...shared, metric: "hrv_rmssd", unit: "ms", value: 38,
      providerField: "heartRateVariability.rootMeanSquareOfSuccessiveDifferencesMilliseconds",
      measurementProtocol: "google_intraday_rmssd",
    });
    const sdnn = validateHealthObservation({
      ...shared, metric: "hrv_sdnn", unit: "ms", value: 52,
      providerField: "heartRateVariability.standardDeviationMilliseconds",
      measurementProtocol: "google_intraday_sdnn",
    });
    expect(rmssd.success && sdnn.success).toBe(true);
    if (!rmssd.success || !sdnn.success) return;
    expect(reconcileDailyAggregates([rmssd.data, sdnn.data]).selected).toHaveLength(2);
  });
});
