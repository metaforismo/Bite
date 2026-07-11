import { z } from "zod";
import { defineTool } from "./types";
import { buildHealthPresentation } from "../health/health-presentation";
import { addCivilDays, civilDateAtTimeZone, civilDayBoundaryUtc } from "../health/civil-time";

/**
 * Return the client snapshot, or a server-selected Apple/Google presentation.
 *
 * The client passes this in the chat request body so the agent has access to
 * up-to-the-minute data without having to round-trip back through the device.
 * If the client did not include a snapshot (e.g. permissions denied), this
 * returns `{ available: false, snapshot: {} }`.
 */

export const SnapshotShape = z
  .object({
    rhr: z.number().optional(),
    hrv: z.number().optional(),
    sleepHours: z.number().optional(),
    weightKg: z.number().optional(),
    heightCm: z.number().optional(),
    activeEnergyKcal: z.number().optional(),
    steps: z.number().optional(),
    respiratoryRate: z.number().optional(),
    oxygenSaturationPercent: z.number().optional(),
    skinTemperatureDeltaCelsius: z.number().optional(),
    coreBodyTemperatureCelsius: z.number().optional(),
    vo2MaxMlKgMin: z.number().optional(),
    sleepCoreMinutes: z.number().optional(),
    sleepDeepMinutes: z.number().optional(),
    sleepRemMinutes: z.number().optional(),
    hrvBaseline60d: z.number().optional(),
    rhrBaseline60d: z.number().optional(),
    capturedAt: z.string().optional(),
    missing: z.array(z.string()).optional(),
    sourceDetails: z.array(z.object({ metric: z.string(), provider: z.string(), sourceFamily: z.string(),
      deviceModel: z.string().nullable(), measurementProtocol: z.string(), physiologicalContext: z.string(),
      qualityFlags: z.array(z.string()) })).optional(),
  })
  .passthrough();

const Output = z.object({
  available: z.boolean(),
  snapshot: SnapshotShape,
});

export const getHealthSnapshotTool = defineTool({
  name: "getHealthSnapshot",
  description:
    "Return today's source-aware health snapshot. Prefer the current iOS snapshot when supplied; " +
    "otherwise use Bite's unified, revision-aware Apple/Google presentation, which fails closed " +
    "on unresolved provider or source-lineage conflicts. It can include resting heart " +
    "rate (rhr), 7-day HRV (hrv), last night's sleepHours plus stage minutes (sleepCoreMinutes, " +
    "sleepDeepMinutes, sleepRemMinutes), respiratoryRate, oxygen saturation, source-distinct temperature, VO2 max, today's steps and activeEnergyKcal, " +
    "latest weightKg/heightCm, 60-day personal baselines (hrvBaseline60d, rhrBaseline60d), and " +
    "capturedAt. Fields listed in `missing` are unavailable — acknowledge gaps, never invent " +
    "values. Use this before recommending intensity, computing TDEE, or interpreting recovery.",
  input: z.object({}).strict(),
  output: Output,
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  async run(_args, ctx) {
    if (!ctx.healthSnapshot) {
      try {
        const row = await ctx.env.DB.prepare("SELECT civil_time_zone_id AS timeZone FROM users WHERE firebase_uid=?")
          .bind(ctx.uid).first<{ timeZone: string | null }>();
        if (!row?.timeZone) return { available: false, snapshot: {} };
        const now = Date.now(), startCivilDate = civilDateAtTimeZone(now, row.timeZone), endCivilDate = addCivilDays(startCivilDate, 1);
        const startAt = civilDayBoundaryUtc(startCivilDate, row.timeZone), endAt = civilDayBoundaryUtc(endCivilDate, row.timeZone);
        const unified = await buildHealthPresentation(ctx.env, ctx.uid, { startAt, endAt, startCivilDate, endCivilDate, preferredProviders: [] });
        const available = unified.metrics.filter((metric) => metric.status === "available" && metric.value !== null);
        const value = (metric: string) => available.find((item) => item.metric === metric)?.value;
        const sleepCore = value("sleep_core"), sleepDeep = value("sleep_deep"), sleepRem = value("sleep_rem");
        const latestPhysicalCapture = available.reduce((latest, item) => Math.max(latest, item.capturedAt ?? 0), 0);
        const snapshot = SnapshotShape.parse({
          rhr: value("resting_heart_rate"), hrv: value("hrv_sdnn") ?? value("hrv_rmssd"), steps: value("steps"),
          activeEnergyKcal: value("active_energy"), weightKg: value("weight"), respiratoryRate: value("respiratory_rate"),
          oxygenSaturationPercent: value("spo2"), skinTemperatureDeltaCelsius: value("skin_temperature_delta"),
          coreBodyTemperatureCelsius: value("core_body_temperature"), vo2MaxMlKgMin: value("vo2_max"),
          sleepCoreMinutes: sleepCore, sleepDeepMinutes: sleepDeep, sleepRemMinutes: sleepRem,
          sleepHours: [sleepCore, sleepDeep, sleepRem].every((item) => item === undefined) ? undefined : ((sleepCore ?? 0) + (sleepDeep ?? 0) + (sleepRem ?? 0)) / 60,
          ...(latestPhysicalCapture > 0 ? { capturedAt: new Date(latestPhysicalCapture).toISOString() } : {}),
          missing: unified.metrics.filter((metric) => metric.status !== "available").map((metric) => metric.metric),
          sourceDetails: available.map((item) => ({ metric: item.metric, provider: item.selectedSource!.provider,
            sourceFamily: item.selectedSource!.sourceFamily, deviceModel: item.selectedSource!.deviceModel,
            measurementProtocol: item.selectedSource!.measurementProtocol, physiologicalContext: item.selectedSource!.physiologicalContext,
            qualityFlags: item.selectedSource!.qualityFlags })),
          sourcePresentationSchemaVersion: 1,
        });
        return { available: available.length > 0, snapshot };
      } catch { return { available: false, snapshot: {} }; }
    }
    // Re-validate against the schema so we don't pass garbage to the model
    // even if the iOS client sent unexpected types.
    const parsed = SnapshotShape.safeParse(ctx.healthSnapshot);
    if (!parsed.success) {
      return { available: false, snapshot: {} };
    }
    return { available: true, snapshot: parsed.data };
  },
});
