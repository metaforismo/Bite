import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { googleHealthConnections, googleHealthDeviceCaches } from "../db/schema";
import { DeviceInventoryError, fetchGoogleHealthDevices, type PairedDeviceDTO } from "../health/google-health-devices";
import { GOOGLE_HEALTH_SCOPES } from "../oauth/google-health-client";
import type { AppBindings } from "../types";

const router = new Hono<AppBindings>();
const SETTINGS_SCOPE = "https://www.googleapis.com/auth/googlehealth.settings.readonly";
const CACHE_TTL_MS = 15 * 60 * 1_000;

router.get("/integrations/google-health/devices", async (c) => {
  const uid = c.get("uid"); if (!uid) return c.json({ error: "unauthorized" }, 401);
  const db = drizzle(c.env.DB);
  const connection = (await db.select({ status: googleHealthConnections.status, scopes: googleHealthConnections.grantedScopesJSON })
    .from(googleHealthConnections).where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
  if (!connection || connection.status === "revocation_pending") return c.json({ error: "google_health_not_connected" }, 409);
  const scopes = parseScopes(connection.scopes);
  if (connection.status === "reauthorization_required" || !scopes.includes(SETTINGS_SCOPE)) {
    return c.json({ error: "google_health_reauthorization_required", missingScopes: GOOGLE_HEALTH_SCOPES.filter((scope) => !scopes.includes(scope)) }, 409);
  }
  const cached = (await db.select().from(googleHealthDeviceCaches).where(eq(googleHealthDeviceCaches.firebaseUid, uid)).limit(1))[0];
  const now = Date.now();
  if (cached && cached.expiresAt > now) return c.json(response("fresh", cached.fetchedAt, cached.expiresAt, parseDevices(cached.devicesJSON)));
  try {
    const devices = await fetchGoogleHealthDevices(c.env, uid);
    const expiresAt = now + CACHE_TTL_MS;
    await db.insert(googleHealthDeviceCaches).values({ firebaseUid: uid, devicesJSON: JSON.stringify(devices), fetchedAt: now, expiresAt })
      .onConflictDoUpdate({ target: googleHealthDeviceCaches.firebaseUid, set: { devicesJSON: JSON.stringify(devices), fetchedAt: now, expiresAt } });
    return c.json(response("fresh", now, expiresAt, devices));
  } catch (error) {
    if (error instanceof DeviceInventoryError && error.code === "permission_denied") {
      return c.json({ error: "google_health_reauthorization_required", missingScopes: [SETTINGS_SCOPE] }, 409);
    }
    if (cached) return c.json(response("stale", cached.fetchedAt, cached.expiresAt, parseDevices(cached.devicesJSON)));
    return c.json({ error: "google_health_devices_unavailable" }, 503);
  }
});

function response(status: "fresh" | "stale", fetchedAt: number, expiresAt: number, devices: PairedDeviceDTO[]) {
  return { schemaVersion: 1 as const, status, fetchedAt, expiresAt, devices };
}
function parseScopes(raw: string): string[] { try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } }
function parseDevices(raw: string): PairedDeviceDTO[] { try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; } }
export default router;
