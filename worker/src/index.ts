import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppBindings } from "./types";
import { firebaseAuth } from "./middleware/auth";
import { privacyBarrier } from "./privacy/barrier";
import { requestLogger, routeTemplate } from "./middleware/log";
import { authenticatedRateLimit, cleanupExpiredRateLimits, publicIpRateLimit } from "./middleware/rate-limit";
import healthRoute from "./routes/health";
import usersRoute from "./routes/users";
import chatRoute from "./routes/chat";
import chatStreamRoute from "./routes/chat-stream";
import filesRoute from "./routes/files";
import v2Route from "./routes/v2";
import healthObservationsRoute from "./routes/health-observations";
import googleHealthSyncRoute from "./routes/google-health-sync";
import healthTrendsRoute from "./routes/health-trends";
import googleHealthDevicesRoute from "./routes/google-health-devices";
import healthPresentationRoute from "./routes/health-presentation";
import privacyRoute from "./routes/privacy";
import { cleanupExpiredPrivacyExports, runDuePrivacyJobs } from "./privacy/runner";
import { runGoogleHealthSyncSweep } from "./health/google-health-sync";
import { runGoogleHealthWebhookInbox } from "./health/google-health-webhook";
import { googleHealthWebhookRoutes } from "./routes/google-health-webhook";
import {
  googleHealthAuthenticatedRoutes,
  googleHealthCallbackRoutes,
  cleanupExpiredGoogleHealthOauthAttempts,
  retryPendingGoogleHealthRevocations,
} from "./routes/google-health-oauth";

/**
 * Bite worker entry point.
 *
 * Layout:
 *   /v1/*   — authenticated API surface, Firebase JWT required.
 *   /       — public: 200 with build info to keep simple uptime checks happy.
 *
 * `firebase-admin` requires the `nodejs_compat` flag, which is set in
 * `wrangler.toml`.
 */

const app = new Hono<AppBindings>();

// CORS first so preflights short-circuit before auth.
app.use(
  "*",
  cors({
    origin: (origin, c) => {
      const allowed = new Set(
        c.env.ALLOWED_ORIGINS.split(",").map((value: string) => value.trim()).filter(Boolean)
      );
      return allowed.has(origin) ? origin : "";
    },
    allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposeHeaders: ["X-Request-ID", "X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset", "Retry-After"],
    maxAge: 600,
  })
);

// Request logging on every request (including unauthenticated ones).
app.use("*", requestLogger());
app.use("*", publicIpRateLimit());

// Public root.
app.get("/", (c) =>
  c.json({
    service: "bite-worker",
    ok: true,
  })
);
app.route("/", googleHealthCallbackRoutes);
app.route("/", googleHealthWebhookRoutes);

// Authenticated API surface.
const v1 = new Hono<AppBindings>();
v1.use("*", firebaseAuth());
v1.use("*", authenticatedRateLimit());
v1.use("*", privacyBarrier());
v1.route("/", healthRoute);
v1.route("/", usersRoute);
v1.route("/", chatRoute);
v1.route("/", chatStreamRoute);
v1.route("/", filesRoute);
v1.route("/", v2Route);
v1.route("/", healthObservationsRoute);
v1.route("/", googleHealthAuthenticatedRoutes);
v1.route("/", googleHealthSyncRoute);
v1.route("/", healthTrendsRoute);
v1.route("/", googleHealthDevicesRoute);
v1.route("/", healthPresentationRoute);
v1.route("/", privacyRoute);
app.route("/v1", v1);

// Top-level error fallback so users never see a stack trace.
app.onError((err, c) => {
  c.set("outcomeCode", "internal_error");
  console.error(JSON.stringify({
    event: "unhandled_error",
    requestId: c.get("requestId"),
    route: routeTemplate(new URL(c.req.url).pathname),
    errorType: err instanceof Error ? err.name : "unknown",
  }));
  return c.json({ error: "internal_error", requestId: c.get("requestId") }, 500);
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

export default {
  fetch: app.fetch,
  scheduled(controller: ScheduledController, env: AppBindings["Bindings"], ctx: ExecutionContext) {
    if (controller.cron === "* * * * *") {
      ctx.waitUntil(Promise.all([
        runGoogleHealthSyncSweep(env),
        runGoogleHealthWebhookInbox(env),
        runDuePrivacyJobs(env),
      ]).then(() => undefined));
      return;
    }
    ctx.waitUntil(Promise.all([
      cleanupExpiredGoogleHealthOauthAttempts(env),
      retryPendingGoogleHealthRevocations(env),
      cleanupExpiredPrivacyExports(env),
      cleanupExpiredRateLimits(env),
    ]).then(() => undefined));
  },
};

// Re-export so tests and tools can import the constructed app directly.
export { app };
