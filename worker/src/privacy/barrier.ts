import type { MiddlewareHandler } from "hono";
import type { AppBindings, Env } from "../types";

export async function hasActiveDeletion(env: Env, uid: string): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      `SELECT 1 AS active
         FROM privacy_jobs
        WHERE firebase_uid = ?1
          AND kind = 'deletion'
          AND status IN ('queued', 'running', 'retry')
        LIMIT 1`
    ).bind(uid).first<{ active: number }>();
    return row?.active === 1;
  } catch (error) {
    // Allows a rolling Worker/migration deployment and legacy isolated route
    // tests to remain readable. Any other database error fails closed.
    if (String(error).includes("no such table: privacy_jobs")) return false;
    throw error;
  }
}

/** Account deletion is a global write/read fence, not a route-local flag.
 * Once installed, only the idempotent deletion creation/status surface stays
 * reachable. This avoids exposing partial data while the runner is sweeping. */
export function privacyBarrier(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const uid = c.get("uid");
    if (!uid) return c.json({ error: "unauthorized" }, 401);
    const path = new URL(c.req.url).pathname;
    const deletionControl =
      path === "/v1/privacy/account-deletions" ||
      /^\/v1\/privacy\/account-deletions\/[0-9a-f-]+$/.test(path);
    if (!deletionControl && await hasActiveDeletion(c.env, uid)) {
      return c.json({ error: "account_deletion_in_progress" }, 409);
    }
    await next();
  };
}
