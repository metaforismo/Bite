import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../types";

export interface RateLimitRule {
  readonly namespace: string;
  readonly limit: number;
  readonly windowMs: number;
}

export const PUBLIC_IP_RULE: RateLimitRule = {
  namespace: "public_ip",
  limit: 180,
  windowMs: 60_000,
};

export const AUTHENTICATED_USER_RULE: RateLimitRule = {
  namespace: "authenticated_user",
  limit: 120,
  windowMs: 60_000,
};

export const EXPENSIVE_USER_RULE: RateLimitRule = {
  namespace: "expensive_user",
  limit: 20,
  windowMs: 60_000,
};

const encoder = new TextEncoder();

async function hmacDigest(secret: string, scope: string, subject: string): Promise<string> {
  if (secret.length < 32) throw new Error("ABUSE_HMAC_KEY must contain at least 32 characters");
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${scope}\u0000${subject}`));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

export async function consumeRateLimit(
  env: AppBindings["Bindings"],
  rule: RateLimitRule,
  subject: string,
  now = Date.now(),
): Promise<RateLimitDecision> {
  const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
  const resetAt = windowStart + rule.windowMs;
  const digest = await hmacDigest(env.ABUSE_HMAC_KEY, rule.namespace, subject);
  const row = await env.DB.prepare(`
    INSERT INTO abuse_rate_limits (
      namespace, subject_digest, window_start, request_count, expires_at
    ) VALUES (?1, ?2, ?3, 1, ?4)
    ON CONFLICT(namespace, subject_digest, window_start) DO UPDATE SET
      request_count = abuse_rate_limits.request_count + 1,
      expires_at = excluded.expires_at
    RETURNING request_count AS requestCount
  `).bind(rule.namespace, digest, windowStart, resetAt + rule.windowMs).first<{ requestCount: number }>();
  if (!row) throw new Error("rate_limit_counter_missing");
  return {
    allowed: row.requestCount <= rule.limit,
    remaining: Math.max(0, rule.limit - row.requestCount),
    resetAt,
  };
}

function isExpensive(path: string, method: string): boolean {
  return method === "POST" && (
    /\/chat\/threads\/[^/]+\/messages$/.test(path)
    || /\/files\/[^/]+\/analyze$/.test(path)
    || path === "/v1/integrations/google-health/sync"
  )
    || (method === "PUT" && /\/files\/[^/]+\/upload$/.test(path))
  ;
}

async function enforce(
  c: Parameters<MiddlewareHandler<AppBindings>>[0],
  rule: RateLimitRule,
  subject: string,
): Promise<Response | undefined> {
  try {
    const decision = await consumeRateLimit(c.env, rule, subject);
    c.header("X-RateLimit-Limit", String(rule.limit));
    c.header("X-RateLimit-Remaining", String(decision.remaining));
    c.header("X-RateLimit-Reset", String(Math.ceil(decision.resetAt / 1000)));
    if (decision.allowed) return undefined;
    c.set("outcomeCode", "rate_limited");
    c.header("Retry-After", String(Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1000))));
    return c.json({ error: "rate_limited", requestId: c.get("requestId") }, 429);
  } catch (error) {
    c.set("outcomeCode", "rate_limit_unavailable");
    console.error(JSON.stringify({
      event: "rate_limit_unavailable",
      requestId: c.get("requestId"),
      namespace: rule.namespace,
      errorType: error instanceof Error ? error.name : "unknown",
    }));
    // Admission control is a security boundary. Never silently bypass it.
    c.header("Retry-After", "5");
    return c.json({ error: "temporarily_unavailable", requestId: c.get("requestId") }, 503);
  }
}

/** Public abuse boundary. Cloudflare supplies CF-Connecting-IP in production. */
export function publicIpRateLimit(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    if (c.env.ABUSE_RATE_LIMIT_ENABLED !== "true") return next();
    if (c.req.method === "OPTIONS") return next();
    const path = new URL(c.req.url).pathname;
    if (path !== "/oauth/google-health/callback" && !path.startsWith("/v1/")) return next();
    const ip = c.req.header("CF-Connecting-IP");
    if (!ip) {
      c.set("outcomeCode", "edge_identity_unavailable");
      c.header("Retry-After", "5");
      return c.json({ error: "temporarily_unavailable", requestId: c.get("requestId") }, 503);
    }
    const response = await enforce(c, PUBLIC_IP_RULE, ip);
    if (response) return response;
    await next();
  };
}

/** Per-user boundary, installed only after Firebase authentication. */
export function authenticatedRateLimit(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    if (c.env.ABUSE_RATE_LIMIT_ENABLED !== "true") return next();
    const uid = c.get("uid");
    if (!uid || c.req.method === "OPTIONS") return next();
    const path = new URL(c.req.url).pathname;
    const rule = isExpensive(path, c.req.method) ? EXPENSIVE_USER_RULE : AUTHENTICATED_USER_RULE;
    const response = await enforce(c, rule, uid);
    if (response) return response;
    await next();
  };
}

export async function cleanupExpiredRateLimits(env: AppBindings["Bindings"], now = Date.now()): Promise<void> {
  // Bounded cleanup avoids turning a cron into an unbounded D1 transaction.
  await env.DB.prepare(`DELETE FROM abuse_rate_limits WHERE rowid IN (
    SELECT rowid FROM abuse_rate_limits WHERE expires_at < ?1 LIMIT 1000
  )`).bind(now).run();
}
