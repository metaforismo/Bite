import type { MiddlewareHandler } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { requestLog } from "../db/schema";
import type { AppBindings } from "../types";
import { hasActiveDeletion } from "../privacy/barrier";
import { logOperationalError } from "../observability";

/**
 * Request-logging middleware.
 *
 * Records every request into `request_log` with path, method, response
 * status, and latency. The insert is fire-and-forget via `c.executionCtx
 * .waitUntil` so logging never blocks the response.
 */
export function requestLogger(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    c.set("requestStartMs", startedAt);
    c.set("requestId", requestId);
    c.header("X-Request-ID", requestId);

    await next();

    const latencyMs = Date.now() - startedAt;
    const status = c.res.status;
    const uid = c.get("uid") ?? null;
    const path = new URL(c.req.url).pathname;
    const method = c.req.method;
    const outcome = c.get("outcomeCode") ?? statusOutcome(status);

    // Structured edge telemetry is deliberately metadata-only. Never add
    // request bodies, query strings, auth headers, emails, raw IPs or UIDs.
    console.log(JSON.stringify({
      event: "http_request",
      requestId,
      method,
      route: routeTemplate(path),
      status,
      outcome,
      latencyMs,
    }));

    const insert = async () => {
      try {
        // Logging must not recreate a user-scoped row after the deletion
        // runner's final D1 sweep.
        if (uid && await hasActiveDeletion(c.env, uid)) return;
        const db = drizzle(c.env.DB);
        await db.insert(requestLog).values({
          firebaseUid: uid,
          path,
          method,
          status,
          latencyMs,
          createdAt: Date.now(),
        });
      } catch (err) {
        // Don't let logging failures surface to the user.
        logOperationalError("error", "request_log_insert_failed", { requestId }, err);
      }
    };

    try {
      c.executionCtx.waitUntil(insert());
    } catch {
      // executionCtx may not be available in some test contexts.
      await insert();
    }
  };
}

function statusOutcome(status: number): string {
  if (status < 400) return "success";
  if (status === 401 || status === 403) return "auth_rejected";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status < 500) return "client_error";
  return "server_error";
}

export function routeTemplate(path: string): string {
  const dynamic: ReadonlyArray<[RegExp, string]> = [
    [/^\/v1\/privacy\/exports\/[^/]+\/entries\/[^/]+$/, "/v1/privacy/exports/:id/entries/:entryId"],
    [/^\/v1\/privacy\/exports\/[^/]+\/manifest$/, "/v1/privacy/exports/:id/manifest"],
    [/^\/v1\/privacy\/exports\/[^/]+$/, "/v1/privacy/exports/:id"],
    [/^\/v1\/privacy\/account-deletions\/[^/]+$/, "/v1/privacy/account-deletions/:id"],
    [/^\/v1\/chat\/threads\/[^/]+\/messages$/, "/v1/chat/threads/:id/messages"],
    [/^\/v1\/chat\/threads\/[^/]+$/, "/v1/chat/threads/:id"],
    [/^\/v1\/files\/[^/]+\/upload$/, "/v1/files/:id/upload"],
    [/^\/v1\/files\/[^/]+\/analyze$/, "/v1/files/:id/analyze"],
    [/^\/v1\/files\/[^/]+$/, "/v1/files/:id"],
  ];
  for (const [pattern, template] of dynamic) if (pattern.test(path)) return template;
  if (SAFE_STATIC_ROUTES.has(path)) return path;
  return "/unmatched";
}

const SAFE_STATIC_ROUTES = new Set([
  "/", "/oauth/google-health/callback", "/v1/health", "/v1/users/me",
  "/v1/chat/threads", "/v1/files/upload-url", "/v1/health-observations",
  "/v1/health-observations/export", "/v1/health-trends/eligibility",
  "/v1/integrations/google-health", "/v1/integrations/google-health/sync",
  "/v1/integrations/google-health/authorization-sessions", "/v1/privacy/exports",
  "/v1/privacy/account-deletions", "/v1/bio-age", "/v1/cycle",
  "/v1/journal/insights", "/v1/today",
]);
