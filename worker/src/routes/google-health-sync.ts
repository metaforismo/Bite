import { Hono } from "hono";
import { z } from "zod";
import { GOOGLE_HEALTH_SYNC_DATA_TYPES } from "../health/google-health-api";
import { ensureGoogleHealthSyncCheckpoints, syncGoogleHealthDataType } from "../health/google-health-sync";
import type { AppBindings } from "../types";

const router = new Hono<AppBindings>();
const Body = z.object({
  dataTypes: z.array(z.enum(GOOGLE_HEALTH_SYNC_DATA_TYPES)).min(1).max(GOOGLE_HEALTH_SYNC_DATA_TYPES.length).optional(),
  maxPages: z.number().int().min(1).max(10).default(4),
  backfillDays: z.number().int().min(1).max(90).default(42),
  rescanDays: z.number().int().min(1).max(90).optional(),
}).strict();

router.post("/integrations/google-health/sync", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const parsed = Body.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  const dataTypes = parsed.data.dataTypes ?? [...GOOGLE_HEALTH_SYNC_DATA_TYPES];
  await ensureGoogleHealthSyncCheckpoints(c.env.DB, uid);
  let remainingPages = parsed.data.maxPages;
  const results = [];
  for (const dataType of dataTypes) {
    if (remainingPages <= 0) break;
    const result = await syncGoogleHealthDataType(c.env, uid, dataType, {
      maxPages: remainingPages, backfillDays: parsed.data.backfillDays,
      rescanDays: parsed.data.rescanDays,
    });
    remainingPages -= result.pages;
    results.push(result);
  }
  return c.json({ results, pagesUsed: parsed.data.maxPages - remainingPages, pageBudget: parsed.data.maxPages });
});

export default router;
