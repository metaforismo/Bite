import { env } from "cloudflare:test";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppBindings } from "../src/types";
import {
  authenticatedRateLimit,
  cleanupExpiredRateLimits,
  consumeRateLimit,
  publicIpRateLimit,
  type RateLimitRule,
} from "../src/middleware/rate-limit";
import { requestLogger, routeTemplate } from "../src/middleware/log";
import { logOperationalError } from "../src/observability";

const DB = (env as unknown as { DB: D1Database }).DB;
const bindings = {
  ...(env as unknown as Record<string, unknown>),
  ABUSE_RATE_LIMIT_ENABLED: "true",
  ABUSE_HMAC_KEY: "rate-limit-test-key-that-is-at-least-32-characters",
} as unknown as AppBindings["Bindings"];

beforeEach(async () => {
  await DB.prepare(`
    CREATE TABLE IF NOT EXISTS abuse_rate_limits (
      namespace text NOT NULL, subject_digest text NOT NULL,
      window_start integer NOT NULL, request_count integer NOT NULL,
      expires_at integer NOT NULL,
      PRIMARY KEY(namespace, subject_digest, window_start)
    )
  `).run();
  await DB.prepare("CREATE INDEX IF NOT EXISTS abuse_rate_limits_expiry_idx ON abuse_rate_limits(expires_at)").run();
  await DB.prepare("DELETE FROM abuse_rate_limits").run();
});

describe("durable abuse rate limits", () => {
  it("atomically bounds concurrent requests and never stores the raw subject", async () => {
    const rule: RateLimitRule = { namespace: "test", limit: 3, windowMs: 60_000 };
    const decisions = await Promise.all(
      Array.from({ length: 5 }, () => consumeRateLimit(bindings, rule, "raw-user-or-ip", 120_123)),
    );
    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(3);
    expect(decisions.filter((decision) => !decision.allowed)).toHaveLength(2);
    const row = await DB.prepare("SELECT subject_digest, request_count FROM abuse_rate_limits").first<{
      subject_digest: string; request_count: number;
    }>();
    expect(row?.request_count).toBe(5);
    expect(row?.subject_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(row?.subject_digest).not.toContain("raw-user-or-ip");
  });

  it("fails closed when the durable counter is unavailable", async () => {
    await DB.exec("DROP TABLE abuse_rate_limits");
    const app = new Hono<AppBindings>();
    app.use("*", async (c, next) => { c.set("uid", "user-1"); await next(); });
    app.use("*", authenticatedRateLimit());
    app.get("/v1/health", (c) => c.json({ ok: true }));
    const response = await app.fetch(new Request("https://bite.test/v1/health"), bindings);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
  });

  it("fails closed on the Google callback when the edge IP is missing", async () => {
    const app = new Hono<AppBindings>();
    app.use("*", requestLogger());
    app.use("*", publicIpRateLimit());
    app.get("/oauth/google-health/callback", (c) => c.json({ reached: true }));
    const response = await app.fetch(
      new Request("https://bite.test/oauth/google-health/callback?state=opaque&code=secret"),
      bindings,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
  });

  it("allows partial-schema tests to disable only the public limiter", async () => {
    const app = new Hono<AppBindings>();
    app.use("*", publicIpRateLimit());
    app.get("/oauth/google-health/callback", (c) => c.json({ reached: true }));
    const response = await app.fetch(
      new Request("https://bite.test/oauth/google-health/callback"),
      { ...bindings, ABUSE_RATE_LIMIT_ENABLED: "false" },
    );
    expect(response.status).toBe(200);
  });

  it("removes only expired counters", async () => {
    await consumeRateLimit(bindings, { namespace: "old", limit: 1, windowMs: 1_000 }, "a", 1_000);
    await consumeRateLimit(bindings, { namespace: "new", limit: 1, windowMs: 60_000 }, "b", 120_000);
    await cleanupExpiredRateLimits(bindings, 3_001);
    const rows = await DB.prepare("SELECT namespace FROM abuse_rate_limits ORDER BY namespace").all<{ namespace: string }>();
    expect(rows.results.map((row) => row.namespace)).toEqual(["new"]);
  });
});

describe("request correlation and safe route telemetry", () => {
  it("generates a server request id and normalizes identifying path segments", async () => {
    const app = new Hono<AppBindings>();
    app.use("*", requestLogger());
    app.get("/files/:id", (c) => c.json({ ok: true }));
    const response = await app.fetch(
      new Request("https://bite.test/files/1f25a98e-7bc1-4eb7-9b07-5eadc34c0ccc"),
      bindings,
    );
    expect(response.headers.get("X-Request-ID")).toMatch(/^[0-9a-f-]{36}$/);
    expect(routeTemplate("/v1/files/1f25a98e-7bc1-4eb7-9b07-5eadc34c0ccc/analyze"))
      .toBe("/v1/files/:id/analyze");
    expect(routeTemplate("/v1/privacy/exports/job-secret/entries/non-uuid-entry-secret"))
      .toBe("/v1/privacy/exports/:id/entries/:entryId");
    expect(routeTemplate("/v1/unknown/patient-alice-sensitive"))
      .toBe("/unmatched");
  });

  it("never serializes exception messages or attached secret properties", () => {
    const calls: string[] = [];
    const original = console.warn;
    console.warn = (value?: unknown) => { calls.push(String(value)); };
    try {
      const error = Object.assign(new Error("token=secret health=188"), { accessToken: "secret" });
      logOperationalError("warn", "safe_test_event", { stage: "known_stage" }, error);
    } finally {
      console.warn = original;
    }
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0])).toEqual({
      event: "safe_test_event", stage: "known_stage", errorType: "Error",
    });
    expect(calls[0]).not.toContain("secret");
    expect(calls[0]).not.toContain("188");
  });
});
