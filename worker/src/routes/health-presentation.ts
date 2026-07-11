import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import { users } from "../db/schema";
import { buildHealthPresentation, type Provider } from "../health/health-presentation";
import { addCivilDays, civilDateAtTimeZone, civilDayBoundaryUtc } from "../health/civil-time";
import type { AppBindings } from "../types";

const router = new Hono<AppBindings>();
const Query = z.object({ windowDays: z.coerce.number().int().min(1).max(90).default(1) }).strict();

router.get("/health/presentation", async (c) => {
  const uid = c.get("uid"); if (!uid) return c.json({ error: "unauthorized" }, 401);
  const parsed = Query.safeParse({ windowDays: c.req.query("windowDays") });
  if (!parsed.success) return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
  const requested = c.req.queries("preferredProvider") ?? [];
  if (requested.some((value) => value !== "apple_health" && value !== "google_health") || new Set(requested).size !== requested.length) {
    return c.json({ error: "invalid_query" }, 400);
  }
  const timeZone = (await drizzle(c.env.DB).select({ value: users.civilTimeZoneId }).from(users).where(eq(users.firebaseUid, uid)).limit(1))[0]?.value;
  if (!timeZone) return c.json({ error: "civil_time_zone_required" }, 409);
  const generatedAt = Date.now();
  const today = civilDateAtTimeZone(generatedAt, timeZone);
  const startCivilDate = addCivilDays(today, -(parsed.data.windowDays - 1));
  const endCivilDate = addCivilDays(today, 1);
  const startAt = civilDayBoundaryUtc(startCivilDate, timeZone);
  const endAt = civilDayBoundaryUtc(endCivilDate, timeZone);
  const presentation = await buildHealthPresentation(c.env, uid, { startAt, endAt, startCivilDate, endCivilDate, preferredProviders: requested as Provider[] });
  c.header("Cache-Control", "private, no-store");
  return c.json({ schemaVersion: 1, generatedAt, window: { startAt, endAt, civilTimeZoneId: timeZone }, ...presentation,
    sourcePreference: { mode: requested.length ? "explicit" : "automatic", providers: requested } });
});

export default router;
