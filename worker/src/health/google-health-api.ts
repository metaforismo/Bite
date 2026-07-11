import { z } from "zod";
import type { Env } from "../types";
import { forceRefreshGoogleAccessToken, getValidGoogleAccessToken } from "../oauth/google-health-token-store";

const API_ORIGIN = "https://health.googleapis.com";
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const ResponseSchema = z.object({
  dataPoints: z.array(z.unknown()).max(10_000).default([]),
  nextPageToken: z.string().max(8_192).optional(),
}).passthrough();

export const GOOGLE_HEALTH_SYNC_DATA_TYPES = [
  "steps", "heart-rate", "weight", "body-fat", "sleep",
  "daily-resting-heart-rate", "daily-heart-rate-variability",
  "heart-rate-variability", "oxygen-saturation", "daily-oxygen-saturation",
  "respiratory-rate-sleep-summary", "daily-respiratory-rate",
  "daily-sleep-temperature-derivations", "run-vo2-max", "vo2-max", "daily-vo2-max",
  "core-body-temperature",
  "active-energy-burned", "active-minutes", "sedentary-period", "exercise",
  "distance", "altitude", "active-zone-minutes", "time-in-heart-rate-zone", "activity-level", "swim-lengths-data",
] as const;
export type GoogleHealthSyncDataType = (typeof GOOGLE_HEALTH_SYNC_DATA_TYPES)[number];

const fieldByType: Record<GoogleHealthSyncDataType, string> = {
  steps: "steps.interval.startTime",
  "heart-rate": "heartRate.sampleTime.physicalTime",
  weight: "weight.sampleTime.physicalTime",
  "body-fat": "bodyFat.sampleTime.physicalTime",
  // Sleep is the one session type whose list filter is defined on civil end
  // time. Offsets in each returned session/stage remain authoritative.
  sleep: "sleep.interval.civilEndTime",
  "daily-resting-heart-rate": "dailyRestingHeartRate.date",
  "daily-heart-rate-variability": "dailyHeartRateVariability.date",
  "heart-rate-variability": "heartRateVariability.sampleTime.physicalTime",
  "oxygen-saturation": "oxygenSaturation.sampleTime.physicalTime",
  "daily-oxygen-saturation": "dailyOxygenSaturation.date",
  "respiratory-rate-sleep-summary": "respiratoryRateSleepSummary.sampleTime.physicalTime",
  "daily-respiratory-rate": "dailyRespiratoryRate.date",
  "daily-sleep-temperature-derivations": "dailySleepTemperatureDerivations.date",
  "run-vo2-max": "runVo2Max.sampleTime.physicalTime",
  "vo2-max": "vo2Max.sampleTime.physicalTime",
  "daily-vo2-max": "dailyVo2Max.date",
  "core-body-temperature": "coreBodyTemperature.sampleTime.physicalTime",
  "active-energy-burned": "activeEnergyBurned.interval.startTime",
  "active-minutes": "activeMinutes.interval.startTime",
  "sedentary-period": "sedentaryPeriod.interval.startTime",
  exercise: "exercise.interval.civilStartTime",
  distance: "distance.interval.startTime", altitude: "altitude.interval.startTime",
  "active-zone-minutes": "activeZoneMinutes.interval.startTime", "time-in-heart-rate-zone": "timeInHeartRateZone.interval.startTime",
  "activity-level": "activityLevel.interval.startTime", "swim-lengths-data": "swimLengthsData.interval.startTime",
};

export interface GoogleHealthPage {
  dataPoints: unknown[];
  nextPageToken: string | null;
}

export class GoogleHealthApiError extends Error {
  constructor(
    public readonly code: "unauthorized" | "permission_denied" | "rate_limited" | "transient" | "invalid_response",
    public readonly retryable: boolean,
    public readonly retryAfterMs: number | null = null
  ) {
    super(code);
    this.name = "GoogleHealthApiError";
  }
}

type Fetcher = typeof fetch;
type Sleeper = (milliseconds: number) => Promise<void>;
let dataFetch: Fetcher = fetch;
let sleep: Sleeper = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
let random: () => number = Math.random;

export function __setGoogleHealthDataTransportForTests(
  fetcher: Fetcher | null,
  sleeper?: Sleeper | null,
  randomizer?: (() => number) | null
): void {
  dataFetch = fetcher ?? fetch;
  sleep = sleeper ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  random = randomizer ?? Math.random;
}

export async function fetchGoogleHealthPage(
  env: Env,
  uid: string,
  input: {
    dataType: GoogleHealthSyncDataType;
    windowStartAt: number;
    windowEndAt: number;
    pageToken: string | null;
    pageSize?: number;
  }
): Promise<GoogleHealthPage> {
  if (!Number.isInteger(input.windowStartAt) || !Number.isInteger(input.windowEndAt) || input.windowEndAt <= input.windowStartAt) {
    throw new GoogleHealthApiError("invalid_response", false);
  }
  const accessToken = await getValidGoogleAccessToken(env, uid);
  let forcedRefreshUsed = false;
  let token = accessToken;
  let lastRetryAfter: number | null = null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await dataFetch(buildGoogleHealthListUrl(input), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    if (response?.status === 401 && !forcedRefreshUsed) {
      token = await forceRefreshGoogleAccessToken(env, uid);
      forcedRefreshUsed = true;
      continue;
    }
    if (response?.ok) {
      const decoded = ResponseSchema.safeParse(await response.json().catch(() => null));
      if (!decoded.success) throw new GoogleHealthApiError("invalid_response", false);
      return { dataPoints: decoded.data.dataPoints, nextPageToken: decoded.data.nextPageToken || null };
    }
    if (response?.status === 401) throw new GoogleHealthApiError("unauthorized", false);
    if (response?.status === 403) throw new GoogleHealthApiError("permission_denied", false);
    if (response && !RETRYABLE_STATUS.has(response.status)) {
      throw new GoogleHealthApiError("invalid_response", false);
    }
    const retryAfterMs = response ? parseRetryAfter(response.headers.get("Retry-After"), Date.now()) : null;
    lastRetryAfter = retryAfterMs;
    if (attempt === 3) {
      const rateLimited = response?.status === 429;
      throw new GoogleHealthApiError(rateLimited ? "rate_limited" : "transient", true, retryAfterMs);
    }
    const retryCap = Math.min(250 * 2 ** attempt, 2_000);
    await sleep(retryAfterMs ?? Math.floor(random() * retryCap));
  }
  throw new GoogleHealthApiError("transient", true, lastRetryAfter);
}

export function buildGoogleHealthListUrl(input: {
  dataType: GoogleHealthSyncDataType;
  windowStartAt: number;
  windowEndAt: number;
  pageToken: string | null;
  pageSize?: number;
}): string {
  const url = new URL(`/v4/users/me/dataTypes/${input.dataType}/dataPoints`, API_ORIGIN);
  const maximumPageSize = input.dataType === "exercise" || input.dataType === "sleep" ? 25 : 10_000;
  url.searchParams.set("pageSize", String(Math.min(Math.max(input.pageSize ?? 500, 1), maximumPageSize)));
  const field = fieldByType[input.dataType];
  const daily = input.dataType.startsWith("daily-");
  // Session types are filtered by civil time, while checkpoints are physical UTC.
  // Cover every valid provider offset (-12:00 through +14:00); sync applies
  // the returned authoritative physical session interval before persistence.
  const session = input.dataType === "sleep" || input.dataType === "exercise";
  const filterStartAt = session ? input.windowStartAt - 12 * 60 * 60 * 1_000 : input.windowStartAt;
  const filterEndAt = session ? input.windowEndAt + 14 * 60 * 60 * 1_000 : input.windowEndAt;
  // Civil filters accept a date or local date-time, never an RFC3339 instant.
  const civil = session || daily;
  const start = new Date(filterStartAt).toISOString().slice(0, daily ? 10 : civil ? 19 : undefined);
  // A daily point represents the entire civil date. The physical checkpoint
  // normally ends during the current UTC day, so its exclusive date bound
  // must advance by one day or today's civil fact can never be fetched.
  const endDate = new Date(filterEndAt);
  const end = daily
    ? new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() + (filterEndAt % 86_400_000 === 0 ? 0 : 1))).toISOString().slice(0, 10)
    : new Date(filterEndAt).toISOString().slice(0, civil ? 19 : undefined);
  url.searchParams.set("filter", `${field} >= \"${start}\" AND ${field} < \"${end}\"`);
  if (input.pageToken) url.searchParams.set("pageToken", input.pageToken);
  return url.toString();
}

function parseRetryAfter(value: string | null, now: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, 60_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(Math.max(date - now, 0), 60_000) : null;
}
