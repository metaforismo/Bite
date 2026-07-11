import { Hono } from "hono";
import { enqueueGoogleHealthWebhook } from "../health/google-health-webhook";
import { secureAuthorizationMatchesEither, verifyGoogleHealthWebhookSignature } from "../health/google-health-webhook-signature";
import type { AppBindings } from "../types";

const MAX_BODY_BYTES = 256 * 1024;
export const googleHealthWebhookRoutes = new Hono<AppBindings>();

googleHealthWebhookRoutes.post("/webhooks/google-health", async (c) => {
  if (!await secureAuthorizationMatchesEither(c.req.header("Authorization") ?? null,
    c.env.GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION, c.env.GOOGLE_HEALTH_WEBHOOK_PREVIOUS_AUTHORIZATION)) {
    c.set("outcomeCode", "google_health_webhook_unauthorized");
    return c.body(null, 401);
  }
  const advertised = Number(c.req.header("Content-Length"));
  if (Number.isFinite(advertised) && advertised > MAX_BODY_BYTES) return c.json({ error: "invalid_webhook_body" }, 413);
  const raw = await readBoundedBody(c.req.raw);
  if (!raw) return c.json({ error: "invalid_webhook_body" }, 413);
  if (!raw.length) return c.json({ error: "invalid_webhook_body" }, 400);
  let decoded: unknown;
  try { decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw)); }
  catch { return c.json({ error: "invalid_webhook_body" }, 400); }
  if (isVerification(decoded)) return c.json({ ok: true }, 201);
  let verified = false;
  try {
    verified = await verifyGoogleHealthWebhookSignature(
      c.env, raw, c.req.header("GOOGLE-HEALTH-API-SIGNATURE") ?? null
    );
  } catch {
    c.set("outcomeCode", "google_health_webhook_keyset_unavailable");
    return c.body(null, 503);
  }
  if (!verified) {
    c.set("outcomeCode", "google_health_webhook_invalid_signature");
    return c.body(null, 401);
  }
  try {
    const digest = await sha256(raw);
    await enqueueGoogleHealthWebhook(c.env, decoded, digest);
    c.set("outcomeCode", "google_health_webhook_accepted");
    return c.body(null, 204);
  } catch {
    c.set("outcomeCode", "google_health_webhook_invalid_payload");
    return c.json({ error: "invalid_webhook_payload" }, 400);
  }
});

function isVerification(value: unknown): boolean {
  return !!value && typeof value === "object" && Object.keys(value).length === 1
    && (value as { type?: unknown }).type === "verification";
}

async function sha256(value: Uint8Array): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}
