import { z } from "zod";
import type { Env } from "../types";
import { forceRefreshGoogleAccessToken, getValidGoogleAccessToken } from "../oauth/google-health-token-store";

const PageSchema = z.object({
  pairedDevices: z.array(z.unknown()).max(1_000).default([]),
  nextPageToken: z.string().max(8_192).optional(),
}).passthrough();
const RawDeviceSchema = z.object({
  name: z.string().max(512).optional(),
  deviceType: z.string().max(120).optional(),
  batteryStatus: z.string().max(120).optional(),
  batteryLevel: z.number().int().min(0).max(100).optional(),
  lastSyncTime: z.string().datetime({ offset: true }).optional(),
  deviceVersion: z.string().max(160).optional(),
  features: z.array(z.string().max(160)).max(100).optional(),
}).passthrough();

export interface PairedDeviceDTO {
  id: string; productName: string | null; deviceType: string;
  batteryPercent: number | null; lastSyncAt: number | null; features: string[];
}

let transport: typeof fetch = fetch;
export function __setGoogleHealthDeviceTransportForTests(value: typeof fetch | null): void { transport = value ?? fetch; }

/** Fetches every official page and returns privacy-minimized devices only. */
export async function fetchGoogleHealthDevices(env: Env, uid: string): Promise<PairedDeviceDTO[]> {
  let token = await getValidGoogleAccessToken(env, uid);
  let refreshed = false;
  let pageToken: string | null = null;
  const devices: PairedDeviceDTO[] = [];
  const seenTokens = new Set<string>();
  do {
    const url = new URL("https://health.googleapis.com/v4/users/me/pairedDevices");
    url.searchParams.set("pageSize", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    let response = await transport(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (response.status === 401 && !refreshed) {
      token = await forceRefreshGoogleAccessToken(env, uid); refreshed = true;
      response = await transport(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    }
    if (!response.ok) throw new DeviceInventoryError(response.status === 403 ? "permission_denied" : "upstream_unavailable");
    const parsed = PageSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new DeviceInventoryError("invalid_response");
    for (const raw of parsed.data.pairedDevices) {
      const device = await normalizeGoogleDevice(uid, raw);
      if (device) devices.push(device);
    }
    pageToken = parsed.data.nextPageToken || null;
    if (pageToken && seenTokens.has(pageToken)) throw new DeviceInventoryError("invalid_response");
    if (pageToken) seenTokens.add(pageToken);
  } while (pageToken && seenTokens.size <= 1_000);
  return [...new Map(devices.map((device) => [device.id, device])).values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function opaqueDeviceId(uid: string, origin: string): Promise<string> {
  const bytes = new TextEncoder().encode(`bite-device-v1\0${uid}\0${origin}`);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export async function normalizeGoogleDevice(uid: string, raw: unknown): Promise<PairedDeviceDTO | null> {
  const device = RawDeviceSchema.safeParse(raw);
  if (!device.success || !device.data.name) return null;
  return {
    id: await opaqueDeviceId(uid, device.data.name), productName: device.data.deviceVersion ?? null,
    deviceType: device.data.deviceType ?? "DEVICE_TYPE_UNSPECIFIED",
    batteryPercent: device.data.batteryLevel ?? null,
    lastSyncAt: device.data.lastSyncTime ? Date.parse(device.data.lastSyncTime) : null,
    features: [...new Set(device.data.features ?? [])].sort(),
  };
}

export class DeviceInventoryError extends Error {
  constructor(public readonly code: "permission_denied" | "upstream_unavailable" | "invalid_response") { super(code); }
}
